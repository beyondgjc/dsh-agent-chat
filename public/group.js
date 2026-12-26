/**
 * 群聊室前端（D-33 预研，零构建原生 JS）。
 * 模式与 app.js 一致：指纹轮询防闪烁、innerHTML 替换后一次性绑定、uiConfirm 替代原生 confirm。
 */
const $ = (sel) => document.querySelector(sel);

const DEFAULT_MOCK_AGENT = { kind: "mock", label: "mock（模拟，零模型调用）", installed: true };

const state = {
  connFail: false,
  request: 0,
  listRequest: 0,
  switching: false,
  visible: true,
  retryMs: null,
  groups: [],
  currentId: null,
  record: null,
  board: [],
  inFlight: [],
  queued: [],
  drafts: new Map(),
  sending: new Set(),
  adding: new Set(),
  cancelling: new Set(),
  boardAfter: 0, // Tier 0 增量轮询游标：本地已收到的最大 seq
  memberConfigs: [],
  lastListFp: null,
  lastBoardKey: null,
  lastRosterKey: null,
  lastHeadKey: null,
  timer: null,
  agents: [DEFAULT_MOCK_AGENT],
  agentsLoaded: false,
  newForm: { cwd: "", members: [] },
  pickerDir: "",
  pickerParent: null,
};

/* 布局折叠：左侧群聊列表 / 右侧成员栏。群聊列表默认恒展开（DSH 面板天然窄，
   不再按窄窗口默认收起——用户手动折叠才记 sessionStorage）；成员栏窄窗口仍默认收起。 */
let asideFolded = "0";
let rosterFolded = "0";

function applyAsideFold() {
  document.body.classList.toggle("aside-folded", asideFolded === "1");
  const b = $("#btn-aside");
  if (b) b.setAttribute("aria-expanded", asideFolded === "1" ? "false" : "true");
}

function applyRosterFold() {
  const view = $("#view");
  if (view) view.classList.toggle("roster-folded", rosterFolded === "1");
  const b = $("#btn-roster");
  if (b) b.setAttribute("aria-expanded", rosterFolded === "1" ? "false" : "true");
}

function initLayoutToggles() {
  let narrow = false;
  try { narrow = window.matchMedia("(max-width: 1020px)").matches; } catch {}
  let a = null, r = null;
  try { a = sessionStorage.getItem("wbAsideFold"); r = sessionStorage.getItem("wbRosterFold"); } catch {}
  asideFolded = a ?? "0"; // 默认展开：只有用户手动折叠过才收起
  rosterFolded = r ?? (narrow ? "1" : "0");
  applyAsideFold();
  const asideBtn = $("#btn-aside");
  if (asideBtn) {
    asideBtn.addEventListener("click", () => {
      asideFolded = asideFolded === "1" ? "0" : "1";
      try { sessionStorage.setItem("wbAsideFold", asideFolded); } catch {}
      applyAsideFold();
    });
  }
}

const esc = Workbench.escape;

/* 结构性图标统一走内联 SVG（零依赖，不用 emoji 充当图标） */
const FOLDER_ICON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M1.8 4.6a1.8 1.8 0 0 1 1.8-1.8h3.1l1.7 1.9h4a1.8 1.8 0 0 1 1.8 1.8v5.9a1.8 1.8 0 0 1-1.8 1.8H3.6a1.8 1.8 0 0 1-1.8-1.8z" stroke-linejoin="round"/></svg>`;

async function api(path, opts = {}) {
  const { timeoutMs = 10_000, ...rest } = opts;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(path, { ...rest, signal: ctrl.signal });
    const body = await r.json();
    if (r.status === 401) throw new Error("登录已失效，请从 DSH 重新打开协作台。");
    if (!r.ok) {
      const err = new Error(body.error || `HTTP ${r.status}`);
      err.body = body;
      throw err;
    }
    return body;
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`请求超时（${timeoutMs / 1000} 秒），请稍后重试`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function post(path, data, opts = {}) {
  return api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data ?? {}), ...opts });
}

function showBanner(msg, kind = "warn") {
  const el = $("#banner");
  el.textContent = msg;
  el.className = `banner ${kind}`;
  el.hidden = false;
  clearTimeout(showBanner.timer);
  showBanner.timer = setTimeout(() => { el.hidden = true; }, 6000);
}

const uiConfirm = Workbench.confirm;

function fmtTime(iso) {
  try { return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
}

/* 成员身份色：显示名哈希 → 固定调色板（全环分布，避开主强调靛青区）；同名恒同色，两主题共用 */
const MEMBER_HUES = [35, 85, 150, 200, 255, 290, 330, 5];
function hueOf(label) {
  let h = 0;
  for (const c of String(label ?? "?")) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return MEMBER_HUES[h % MEMBER_HUES.length];
}
function firstChar(label) {
  return esc([...String(label ?? "?")][0] ?? "?");
}

/* ---------------- 群列表 ---------------- */

async function refreshList() {
  const request = ++state.listRequest;
  const d = await api("/api/groups");
  if (request !== state.listRequest) return;
  const fp = JSON.stringify([d.groups, state.currentId]);
  if (fp === state.lastListFp) return;
  state.lastListFp = fp;
  state.groups = d.groups;
  const el = $("#group-list");
  el.innerHTML = state.groups
    .map(
      (g) => `
    <button type="button" class="disc-item ${g.id === state.currentId ? "sel" : ""}${g.closedAt ? " closed" : ""}" data-id="${esc(g.id)}">
      <div><strong>${esc(g.name)}</strong></div>
      <div class="muted small">成员 ${g.activeMembers} · 消息 ${g.messageSeq}${g.closedAt ? " · 已关闭" : ""}</div>
    </button>`,
    )
    .join("");
  for (const node of el.querySelectorAll(".disc-item")) {
    node.addEventListener("click", async () => {
      await openGroup(node.dataset.id);
      $("#composer")?.focus();
    });
  }
}

/* ---------------- 群详情 ---------------- */

async function openGroup(id, { silent = false } = {}) {
  if (!id || (silent && (state.currentId !== id || state.switching || $("#view").hidden))) return;
  const version = ++state.request;
  const after = silent ? state.boardAfter : 0;
  clearTimeout(state.timer);
  if (!silent) {
    state.switching = true;
    $("#load-status").textContent = "正在打开群聊…";
    $("#load-status").hidden = false;
    $("#view").inert = true;
  }
  try {
    const d = await api(`/api/groups/${encodeURIComponent(id)}${after ? "?after=" + after : ""}`);
    if (version !== state.request) return;
    let data = d;
    let board = after && !d.board.length ? state.board : Workbench.mergeBoard(after ? state.board : [], d.board);
    if (after && (d.topSeq < after || (d.topSeq != null && d.topSeq !== board.at(-1)?.seq) ||
      d.board.some((m, i) => m.seq !== after + i + 1))) {
      data = await api(`/api/groups/${encodeURIComponent(id)}`);
      board = Workbench.mergeBoard([], data.board);
    }
    if (version !== state.request) return;
    markConnOk();
    const previous = state.currentId;
    const full = !after || data !== d;
    state.board = board;
    state.boardAfter = board.at(-1)?.seq ?? 0;
    state.currentId = id;
    state.record = data.record;
    state.inFlight = data.inFlight ?? [];
    state.queued = data.queued ?? [];
    state.canCancel = Array.isArray(data.queued);
    if (id !== previous) {
      state.configError = false;
      state.memberConfigs = [];
      $("#composer").value = state.drafts.get(id) ?? "";
      $("#am-label").value = $("#am-env").value = $("#am-role").value = "";
      $("#add-member").open = false;
      renderAgentHint();
    }
    const headKey = JSON.stringify([data.record.name, data.record.cwd, data.record.closedAt, data.record.members.length]);
    if (!silent) {
      $("#empty").hidden = true;
      $("#view").hidden = false;
      $("#new-form").hidden = true;
      if (matchMedia("(max-width: 680px)").matches) { asideFolded = "1"; applyAsideFold(); }
      if (matchMedia("(max-width: 830px)").matches) rosterFolded = "1";
      try { sessionStorage.setItem("wbLastGroup", id); } catch {}
      state.lastBoardKey = null;
      state.lastRosterKey = null;
      state.lastHeadKey = null;
    }
    if (headKey !== state.lastHeadKey) {
      state.lastHeadKey = headKey;
      renderHead();
    }
    if (full || board.length !== state.lastBoardKey) {
      state.lastBoardKey = board.length;
      renderBoard(full, !silent);
    }
    renderActivity();
    updateRoster();
    refreshList().catch(() => {});
    // 配置探测独立完成，不能延后消息或阻塞停止操作。
    if (!state.record.closedAt && state.record.members.some((m) => !m.leftAt && m.appId !== "mock")) {
      api(`/api/groups/${encodeURIComponent(id)}/configs`).then((c) => {
        if (version !== state.request) return;
        state.memberConfigs = c.configs ?? [];
        state.configError = false;
        updateRoster();
      }).catch(() => {
        if (version !== state.request) return;
        state.configError = true;
        updateRoster();
      });
    }
  } catch (err) {
    if (version !== state.request) return;
    if (!silent) showBanner(`加载失败：${err.message}`);
    else markConnFail();
  } finally {
    if (version === state.request) {
      state.switching = false;
      $("#load-status").hidden = true;
      $("#view").inert = false;
      updateComposer();
      schedulePoll();
    }
  }
}

function updateRoster() {
  const key = JSON.stringify([state.record.members, state.record.closedAt, state.inFlight,
    state.queued, state.memberConfigs, state.configError]);
  if (state.lastRosterKey === key) return;
  state.lastRosterKey = key;
  renderRoster();
  renderMentionChips();
}

function schedulePoll() {
  clearTimeout(state.timer);
  if (!state.currentId || state.switching || $("#view").hidden) return;
  // 常驻 iframe 切走（document.hidden）降频 30s；连接故障期退避重试；正常期原节奏
  const delay = state.connFail
    ? (state.retryMs ?? 1000)
    : document.hidden || !state.visible
      ? 30000
      : state.inFlight.length > 0 || state.queued.length > 0
        ? 1500
        : 5000;
  state.timer = setTimeout(() => openGroup(state.currentId, { silent: true }), delay);
}

// 回到前台立即拉一次并恢复原节奏（keep-alive 下面板切走期间轮询已降频）
Workbench.init({
  refresh: () => loadAgentKinds(true),
  post, notify: showBanner,
  visibility(visible) {
    if (state.visible === visible) return;
    state.visible = visible;
    if (visible && state.currentId && !state.switching && !$("#view").hidden)
      openGroup(state.currentId, { silent: true });
    else schedulePoll();
  },
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.visible && state.currentId && !$("#view").hidden) {
    clearTimeout(state.timer);
    openGroup(state.currentId, { silent: true });
  }
});

/** 连接故障：只在状态翻转时弹一次横幅；游标保持，schedulePoll 按退避间隔重试 */
function markConnFail() {
  state.retryMs = Math.min((state.retryMs ?? 500) * 2, 15000);
  if (!state.connFail) {
    state.connFail = true;
    showBanner("连接中断，自动重试中……（workbench 可能正在重启）");
  }
  schedulePoll();
}

function markConnOk() {
  if (state.connFail) {
    state.connFail = false;
    state.retryMs = null;
    showBanner("已重连。", "ok");
  }
}

function renderHead() {
  const r = state.record;
  $("#head").innerHTML = `
    <div class="group-head-row">
      <h2>${esc(r.name)}</h2>
      <span class="badge" id="group-status"></span>
      <span class="muted small group-path" title="${esc(r.cwd)}">${FOLDER_ICON} ${esc(r.cwd)}</span>
      <span class="spacer"></span>
      <button id="btn-roster" class="ghost" aria-expanded="true" title="折叠/展开成员栏">成员 <span id="btn-roster-label"></span><span class="chev" aria-hidden="true">›</span></button>
    </div>`;
  const rosterBtn = $("#btn-roster");
  if (rosterBtn) {
    rosterBtn.addEventListener("click", () => {
      rosterFolded = rosterFolded === "1" ? "0" : "1";
      try { sessionStorage.setItem("wbRosterFold", rosterFolded); } catch {}
      applyRosterFold();
    });
  }
  applyRosterFold();
}

function renderMentionChips() {
  const el = $("#mention-chips");
  const active = state.record.members.filter((m) => !m.leftAt);
  el.innerHTML = active
    .map(
      (m) =>
        `<button type="button" class="opt-chip" style="--mh:${hueOf(m.label)}" data-mention="${esc(m.label)}" aria-label="插入点名 @${esc(m.label)}">@${esc(m.label)}</button>`,
    )
    .join("");
  for (const b of el.querySelectorAll("[data-mention]")) {
    b.addEventListener("click", () => {
      const ta = $("#composer");
      ta.value = `${ta.value}${ta.value && !ta.value.endsWith(" ") ? " " : ""}@${b.dataset.mention} `;
      ta.dispatchEvent(new Event("input"));
      ta.focus();
    });
  }
}

const STALE_ICON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 2.6 14.6 13.4H1.4z" stroke-linejoin="round"/><path d="M8 6.6v3" stroke-linecap="round"/><circle cx="8" cy="11.6" r="0.9" fill="currentColor" stroke="none"/></svg>`;

function renderActivity() {
  const label = (id) => state.record.members.find((m) => m.episodeId === id)?.label ?? id;
  const parts = [];
  if (state.inFlight.length) parts.push("正在处理 · " + state.inFlight.map(label).join("、"));
  if (state.queued.length) parts.push("等待中 · " + state.queued.map(label).join("、"));
  const busy = parts.length > 0;
  const status = $("#group-status");
  status.textContent = state.record.closedAt ? "已关闭" : busy ? "协作中" : "空闲";
  status.className = "badge " + (busy ? "run" : "");
  $(".activity").hidden = !busy;
  $("#activity-label").textContent = parts.join("　");
  const stop = $("#stop-turn");
  stop.hidden = !state.canCancel;
  stop.disabled = state.cancelling.has(state.currentId);
  stop.textContent = stop.disabled ? "停止中…" : "停止本轮";
}

async function stopTurn() {
  const id = state.currentId;
  if (!id || state.cancelling.has(id) || state.switching) return;
  state.cancelling.add(id);
  renderActivity();
  try {
    const d = await post(`/api/groups/${id}/cancel`, {}, { timeoutMs: 60_000 });
    if (id === state.currentId) showBanner(
      `确认取消 ${d.cancelled}，清除排队 ${d.discarded}。` +
      (d.unconfirmed ? `另有 ${d.unconfirmed} 个任务未确认停止，请核对外部应用。` : "可继续发言。"),
      d.unconfirmed ? "warn" : "ok");
  } catch (err) {
    if (id === state.currentId) showBanner("停止未确认，请核对成员状态。" + err.message);
  } finally {
    state.cancelling.delete(id);
    if (id === state.currentId && state.record) {
      renderActivity();
      await openGroup(id, { silent: true });
    }
  }
}

function messageHtml(m) {
  const isUser = m.author.kind === "user";
  const isSys = m.author.kind === "system";
  const who = isUser ? (m.author.via ? "经 " + m.author.via + " 转发" : "我") :
    isSys ? "系统" : (m.author.label ?? m.author.episodeId ?? "成员");
  const origin = Number.isSafeInteger(m.basedOn) && m.basedOn > 0
    ? `<button class="ghost reference" data-ref="${m.basedOn}" title="查看回复所依据的最后一条消息">基于 #${m.basedOn}</button>` : "";
  const content = Workbench.markdown(m.text, m.mentions);
  const long = m.text.length > 1800 || m.text.split("\n").length > 32;
  const body = long ? `<details><summary>${esc(m.text.slice(0, 68))}…（${m.text.length} 字）</summary>${content}</details>` : content;
  const tag = m.stale ? `<span class="stale-tag" title="生成期间有其他成员发言，未包含在本次上下文中">${STALE_ICON}未读到新发言</span>` : "";
  return `<article id="msg-${m.seq}" class="bubble ${esc(m.author.kind)}" tabindex="-1" style="--mh:${hueOf(m.author.label)}">
    ${isSys ? "" : avatarHtmlFor(m, isUser)}
    <div class="body"><div class="who">${esc(who)} <span class="meta">#${m.seq} · ${fmtTime(m.at)}</span>${origin}${tag}</div>
    <div class="txt markdown">${body}</div></div></article>`;
}

function atBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 60;
}

function renderBoard(full, switched) {
  const el = $("#board");
  const follow = switched || atBottom(el);
  const offset = el.scrollTop;
  const last = full ? 0 : el.querySelectorAll("article").length;
  if (last === 0) el.replaceChildren();
  if (!state.board.length) {
    el.innerHTML = '<div class="board-empty">发起讨论，所有在群成员都可以回复。<br>也可以 @ 一位成员单独提问。</div>';
  } else {
    el.insertAdjacentHTML("beforeend", state.board.slice(last).map(messageHtml).join(""));
  }
  el.scrollTop = follow ? el.scrollHeight : offset;
  $("#latest").hidden = follow;
}

function avatarHtmlFor(m, isUser) {
  if (isUser) return `<span class="avatar user" aria-hidden="true">我</span>`;
  return `<span class="avatar" aria-hidden="true">${firstChar(m.author.label)}</span>`;
}

function renderRoster() {
  const id = state.record.id;
  const isCurrent = () => id === state.currentId && !state.switching && !$("#view").hidden;
  const el = $("#roster");
  const active = state.record.members.filter((m) => !m.leftAt).length;
  const count = $("#roster-count");
  if (count) count.textContent = `${active}/${state.record.members.length} 在群`;
  const toggleLabel = $("#btn-roster-label");
  if (toggleLabel) toggleLabel.textContent = `${active}/${state.record.members.length}`;
  el.innerHTML = state.record.members
    .map((m) => {
      const inFlight = state.inFlight.includes(m.episodeId);
      const status = m.needsAuth && !m.leftAt
        ? `<span class="badge warn" title="该应用要求登录认证（ACP auth_required）">需要登录</span>`
        : m.leftAt
        ? `<span class="badge ${m.needsReview ? "warn" : ""}"${m.needsReview ? ' title="在途回合取消未确认，待核对"' : ""}>${m.needsReview ? "已移出·待核对" : "已移出"}</span>`
        : inFlight
          ? `<span class="badge run">回合中…</span>`
          : state.queued.includes(m.episodeId) ? `<span class="badge run">排队中</span>`
          : `<span class="badge">${m.needsReview ? "待核对" : m.sessionId ? "已有会话" : "未建会话"}</span>`;
      const kick = !m.leftAt && !state.record.closedAt
        ? `<button type="button" class="ghost" data-kick="${esc(m.episodeId)}" data-label="${esc(m.label)}">移除</button>`
        : "";
      // ACP 认证门（terminal 型）：打开登录终端 + 完成后清除重试
      const authBtns = m.needsAuth && !m.leftAt && !state.record.closedAt
        ? `<button type="button" class="ghost" data-auth-launch="${esc(m.episodeId)}">打开登录向导</button>
           <button type="button" class="ghost" data-auth-clear="${esc(m.episodeId)}">已登录，重试</button>`
        : "";
      // 归队：已移出的成员可原样复活（保留会话记忆）；needsReview 的归队走强制新会话
      const readd = m.leftAt && !state.record.closedAt
        ? `<button type="button" class="ghost" data-readd="${esc(m.episodeId)}" data-label="${esc(m.label)}" data-fresh="${m.needsReview ? "1" : ""}">${m.needsReview ? "归队（新会话）" : "归队"}</button>`
        : "";
      // 档位行：非 mock 成员可改读写模式（全员开放——发现 readOnly 模式走协议级硬护栏，
      // 未发现仅提示词软约束，选项诚实标注）；发现过模型档位的再加模型/思考强度下拉。
      // 下一回合生效，不中断会话。两行布局：模型|思考 一行，模式独行（窄栏挤不下三列）。
      const cfgEntry = (state.memberConfigs || []).find((x) => x.episodeId === m.episodeId);
      const cfg = cfgEntry && cfgEntry.config;
      let tierRow = "";
      if (!state.record.closedAt && !m.leftAt && m.appId !== "mock") {
        const enforceable = !!cfgEntry?.readonlyEnforceable;
        const discovered = !!cfgEntry && !!cfgEntry.config;
        // 只在真实发现过才宣称软/硬：引擎换代后发现缓存清零、尚未重接时不下结论
        const roLabel = discovered && !enforceable ? "只读（仅提示）" : discovered ? "只读（协议模式）" : "只读（能力待确认）";
        const sel = (kind, opts) =>
          `<select class="tier" aria-label="${esc(m.label)} ${({model:"模型",reasoning:"思考强度",mode:"读写模式"})[kind]}" data-ep="${esc(m.episodeId)}" data-kind="${kind}" style="font-size:11.5px;width:100%;min-width:0">${opts}</select>`;
        const rows = [];
        if (!discovered) {
          // 后台重接已由 /configs 触发（connecting 去重）；冷适配器数十秒内自动补齐
          rows.push(`<p class="muted" style="font-size:11px;margin:0 0 2px">${state.configError ? "档位暂不可用，正在重试" : "正在检查可用档位…"}</p>`);
        }
        if (cfg && cfg.modelConfigId) {
          rows.push(
            `<div style="display:flex;gap:4px;margin-top:4px">`
            + `<div style="flex:1;min-width:0">${sel("model", [`<option value="">应用默认</option>`].concat(
              (cfg.modelOptions || []).map((o) => `<option value="${esc(o.value)}" ${m.config?.model === o.value ? "selected" : ""}>${esc(o.name)}</option>`)
            ).join(""))}</div>`
            + `<div style="flex:1;min-width:0">${sel("reasoning", [`<option value="">应用默认</option>`].concat(
              (cfg.reasoningOptions || []).map((o) => `<option value="${esc(o.value)}" ${m.config?.reasoning === o.value ? "selected" : ""}>${esc(o.name)}</option>`)
            ).join(""))}</div>`
            + `</div>`,
          );
        }
        rows.push(
          `<div style="margin-top:4px">${sel("mode", `<option value="" ${m.config?.mode !== "readonly" ? "selected" : ""}>读写（默认）</option>`
            + `<option value="readonly" ${m.config?.mode === "readonly" ? "selected" : ""}>${roLabel}</option>`)}</div>`,
        );
        tierRow = rows.join("");
      }
      // 布局（用户定案 2026-11-17）：踢出/归队/登录按钮收进名字行右端（mr-actions），
      // 档位行铺满整行宽——按钮不再整列占右侧、下拉不再被挤窄
      return `<div class="member-row${m.leftAt ? " left" : ""}" style="--mh:${hueOf(m.label)}">
        <span class="avatar sm" aria-hidden="true">${firstChar(m.label)}</span>
        <div class="grow">
          <div class="mr-top"><strong>${esc(m.label)}</strong>${status}<span class="mr-actions">${authBtns}${kick}${readd}</span></div>
          <div class="muted small">${esc(m.appId)}${m.role ? " · " + esc(m.role) : ""}</div>
          ${tierRow}
        </div>
      </div>`;
    })
    .join("");
  for (const sel of el.querySelectorAll("select.tier")) {
    sel.addEventListener("change", async () => {
      const ep = sel.dataset.ep;
      if (!isCurrent()) return;
      try {
        await post(`/api/groups/${id}/member-config`, {
          episodeId: ep,
          [sel.dataset.kind]: sel.value,
        });
        if (!isCurrent()) return;
        showBanner("档位已更新——下一回合提交前应用。", "ok");
      } catch (err) { if (!isCurrent()) return; showBanner(`档位设置失败：${err.message}`); renderRoster(); }
    });
  }
  for (const b of el.querySelectorAll("[data-kick]")) {
    b.addEventListener("click", async () => {
      if (!(await uiConfirm(`把「${b.dataset.label}」移出群聊？在途回合会被取消并等待核对。`))) return;
      if (!isCurrent()) return;
      try {
        const r = await post(`/api/groups/${id}/kick`, { episodeId: b.dataset.kick });
        if (!isCurrent()) return;
        showBanner(r.needsReview ? "已移出，但在途回合取消未获确认——标记待核对。" : "已移出群聊。", r.needsReview ? "warn" : "ok");
        await openGroup(id, { silent: true });
      } catch (err) { if (!isCurrent()) return; showBanner(`踢出失败：${err.message}`); }
    });
  }
  for (const b of el.querySelectorAll("[data-auth-launch]")) {
    b.addEventListener("click", async () => {
      if (!isCurrent()) return;
      try {
        await post(`/api/groups/${id}/auth/${encodeURIComponent(b.dataset.authLaunch)}/launch`);
        if (!isCurrent()) return;
        showBanner("已打开登录终端窗口——完成登录后关闭窗口，再点「已登录，重试」。", "ok");
      } catch (err) { if (!isCurrent()) return; showBanner(`打开登录向导失败：${err.message}`); }
    });
  }
  for (const b of el.querySelectorAll("[data-auth-clear]")) {
    b.addEventListener("click", async () => {
      if (!isCurrent()) return;
      try {
        await post(`/api/groups/${id}/auth/${encodeURIComponent(b.dataset.authClear)}/clear`);
        if (!isCurrent()) return;
        showBanner("已清除认证标记——下回合自动重试。", "ok");
        await openGroup(id, { silent: true });
      } catch (err) { if (!isCurrent()) return; showBanner(`清除失败：${err.message}`); }
    });
  }
  for (const b of el.querySelectorAll("[data-readd]")) {
    b.addEventListener("click", async () => {
      const fresh = b.dataset.fresh === "1";
      if (!(await uiConfirm(fresh
        ? `让「${b.dataset.label}」以新会话归队？（旧会话不可信，会丢失记忆但能看到全量板面）`
        : `让「${b.dataset.label}」归队？将保留会话记忆，只收归队后的新消息。`))) return;
      if (!isCurrent()) return;
      try {
        const r = await post(`/api/groups/${id}/readd`, { episodeId: b.dataset.readd });
        if (!isCurrent()) return;
        showBanner(r.sessionReused ? `「${b.dataset.label}」已归队——会话记忆保留。` : `「${b.dataset.label}」已归队（新会话）。`, "ok");
        await openGroup(id, { silent: true });
      } catch (err) { if (!isCurrent()) return; showBanner(`归队失败：${err.message}`); }
    });
  }
}

/* ---------------- 发消息 ---------------- */

function updateComposer() {
  const ta = $("#composer");
  const sending = state.sending.has(state.currentId);
  const closed = Boolean(state.record?.closedAt);
  ta.disabled = closed || !state.currentId;
  const btn = $("#btn-send");
  btn.disabled = ta.disabled || state.switching || sending || !ta.value.trim();
  btn.textContent = sending ? "发送中…" : "发送";
  ta.style.height = "auto";
  ta.style.height = Math.min(154, ta.scrollHeight + 2) + "px";
  $("#mention-chips").hidden = closed;
  $("#add-member").hidden = closed;
  $("#compose-help").textContent = closed ? "群聊已关闭，可查看记录。" :
    state.record?.members.some((m) => !m.leftAt) ? "Enter 发送，Shift + Enter 换行" : "暂无在群成员，消息只会保存到记录。";
}

async function sendComposer() {
  const ta = $("#composer");
  const id = state.currentId;
  const draft = ta.value;
  const text = draft.trim();
  if (!id || !text || state.record?.closedAt || state.switching || state.sending.has(id)) return;
  state.sending.add(id);
  updateComposer();
  try {
    await post(`/api/groups/${id}/messages`, { text });
    if (state.drafts.get(id) === draft) state.drafts.delete(id);
    if (id !== state.currentId) return;
    if (ta.value === draft) ta.value = "";
    await openGroup(id, { silent: true });
  } catch (err) {
    if (id === state.currentId) showBanner(`未确认发送，请先核对消息记录。${err.message}`);
  } finally {
    state.sending.delete(id);
    if (id === state.currentId) { updateComposer(); if (!ta.value) ta.focus(); }
  }
}

/* ---------------- 拉人 ---------------- */

let agentKindsInFlight = null;
let forcedAgentKindsInFlight = null;

function loadAgentKinds(forceRefresh = false) {
  if (forcedAgentKindsInFlight) return forcedAgentKindsInFlight;
  if (forceRefresh) {
    forcedAgentKindsInFlight = (async () => {
      await agentKindsInFlight?.catch(() => {});
      return readAgentKinds(true);
    })().finally(() => { forcedAgentKindsInFlight = null; });
    return forcedAgentKindsInFlight;
  }
  agentKindsInFlight ??= readAgentKinds(false).finally(() => { agentKindsInFlight = null; });
  return agentKindsInFlight;
}

async function readAgentKinds(forceRefresh) {
  const d = await api(forceRefresh ? "/api/agents?refresh=1" : "/api/agents");
  // 目录序 = registry CDN 原生数组序（不稳定，内置尾巴吊底）：mock 保持置顶默认，
  // 其余按 kind 字母序——已安装/未安装两个 optgroup 各自有序、codebuddy 归位
  const kinds = (d.agents ?? [])
    .map((a) => {
      const ver = a.version ?? "";
      const latest = a.latestVersion ?? ver;
      const upg = !!(a.installed && a.updateAvailable);
      return {
        kind: a.kind,
        rollbackVersion: a.rollbackVersion,
        verified: a.verified,
        label: upg ? `${a.kind}（${ver} → 可升级 ${latest}）` : `${a.kind}（${ver}）`,
        pkg: a.pkg ?? "",
        version: ver,
        installedVersion: a.installedVersion ?? null,
        latestVersion: latest,
        updateAvailable: upg,
        distKind: a.distKind ?? "npx",
        installed: !!a.installed,
        login: !!a.login,
        loginNote: a.loginNote ?? null,
      };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind));
  state.agents = [DEFAULT_MOCK_AGENT].concat(kinds);
  state.agentsLoaded = true;
  renderAgentSelect();
  refreshNewFormAgentSelects();
  return d;
}

/* 应用下拉选项（含未安装分组）；建群表单与拉人下拉共用 */
function agentOptionsHtml(selected) {
  const installed = state.agents.filter((a) => a.installed);
  const missing = state.agents.filter((a) => !a.installed);
  const opt = (a) => `<option value="${esc(a.kind)}" ${a.kind === selected ? "selected" : ""}>${esc(a.label)}${a.verified === false ? " · 通用适配，未验证" : ""}</option>`;
  return (
    installed.map(opt).join("") +
    (missing.length
      ? `<optgroup label="未安装（选中后可一键安装）">${missing.map(opt).join("")}</optgroup>`
      : "")
  );
}

/* 应用下拉：已安装 / 未安装（置灰分组，选中后可一键安装） */
function renderAgentSelect() {
  const sel = $("#am-app");
  if (!sel) return;
  sel.onchange = () => renderAgentHint();
  const installed = state.agents.filter((a) => a.installed);
  sel.innerHTML = agentOptionsHtml(sel.value);
  if (!state.agents.some((a) => a.kind === sel.value)) {
    sel.value = installed[0]?.kind ?? "mock";
  }
  renderAgentHint();
}

function renderAgentHint() {
  const hint = $("#am-agent-hint");
  if (!hint) return;
  const cur = state.agents.find((a) => a.kind === $("#am-app")?.value);
  $("#am-env-row").hidden = cur?.kind !== "mock";
  $("#am-add").disabled = !cur?.installed || state.adding.has(state.currentId);
  if (!cur) { hint.hidden = true; return; }
  if (cur.installed && !cur.updateAvailable) {
    // 已安装且无更新：仅在需要登录时给出登录向导入口（不探测登录态——失败信号驱动）
    hint.hidden = !(cur.login || cur.rollbackVersion || cur.verified === false);
    hint.innerHTML = "";
    hint.classList.toggle("info", !!cur.login);
    if (cur.login) {
      hint.innerHTML =
        `<div class="ih-head">${INFO_SVG}<span>首次使用 ${esc(cur.kind)} 需登录</span></div>` +
        `<div class="ih-detail">${esc(cur.loginNote ?? "")}</div>` +
        `<div class="ih-actions"><button type="button" class="ghost" data-login-kind="${esc(cur.kind)}">打开登录窗口</button></div>`;
      hint.querySelector("[data-login-kind]")?.addEventListener("click", async () => {
        try { await post(`/api/agents/${cur.kind}/login`); showBanner("已打开登录终端窗口——完成登录后关闭窗口并重试。", "ok"); }
        catch (e) { showBanner(`打开登录窗口失败：${e.message}`); }
      });
    }
    if (cur.verified === false) hint.insertAdjacentHTML("beforeend", "<p>通用适配，接入能力尚未验证。</p>");
    hint.insertAdjacentHTML("beforeend", Workbench.rollbackButton(cur));
    return;
  }
  const isUpgrade = !!(cur.installed && cur.updateAvailable);
  hint.classList.toggle("info", isUpgrade);
  hint.hidden = false;
  hint.innerHTML = installCardHtml(cur, installUi[cur.kind]);
  hint.querySelector("[data-install-kind]")?.addEventListener("click", () => installAgent(cur));
  hint.querySelector("[data-login-kind]")?.addEventListener("click", async () => {
    try { const r = await post(`/api/agents/${cur.kind}/login`); showBanner("已打开登录终端窗口——完成登录后关闭窗口并重试。", "ok"); }
    catch (e) { showBanner(`打开登录窗口失败：${e.message}`); }
  });
}

async function addMember() {
  const appId = $("#am-app").value;
  const label = $("#am-label").value.trim();
  const id = state.currentId;
  const role = $("#am-role").value.trim();
  const envRaw = appId === "mock" ? $("#am-env").value.trim() : "";
  if ($("#am-add").disabled || !id || state.switching || state.adding.has(id)) return;
  let env;
  if (envRaw) {
    try { env = JSON.parse(envRaw); } catch { showBanner("env 不是合法 JSON"); return; }
  }
  try {
    state.adding.add(id);
    $("#am-add").disabled = true;
    const r = await post(`/api/groups/${id}/members`, { appId, label: label || undefined, role, env }, { timeoutMs: 90_000 });
    if (id !== state.currentId) return;
    $("#am-role").value = "";
    showBanner(`已添加 ${r.member.label}，请查看成员状态。`, "ok");
    $("#am-label").value = "";
    $("#am-env").value = "";
    $("#add-member")?.removeAttribute("open"); // 拉人成功 → 收起表单（结果横幅 + 成员栏可见）
    await openGroup(state.currentId, { silent: true });
  } catch (err) { if (id === state.currentId) showBanner(`添加失败：${err.message}`); }
  finally { state.adding.delete(id); renderAgentHint(); }
}

/* ---------------- 新建群 ---------------- */

/* 安装/登录引导卡（建群表单与拉人下拉共用）：结构化呈现，告别裸文本 */
const WARN_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">' +
  '<path d="M8 2.2 14.6 13.4H1.4Z" stroke-linejoin="round"/><path d="M8 6.4v3.2"/>' +
  '<circle cx="8" cy="11.7" r=".7" fill="currentColor" stroke="none"/></svg>';
const INFO_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">' +
  '<circle cx="8" cy="8" r="6.2"/><path d="M8 7.4v3.4"/><circle cx="8" cy="5.2" r=".7" fill="currentColor" stroke="none"/></svg>';

function installStatusHtml(st, isUpgrade = false) {
  return st?.running
    ? `<span class="ih-status">${isUpgrade ? "升级中…" : "安装中…"}</span>`
    : st?.code === 0
      ? `<span class="ih-status">${isUpgrade ? "升级完成 ✓" : "安装完成 ✓"}</span>`
      : st?.code != null && st.code !== 0
        ? `<span class="ih-status">失败（退出码 ${st.code}）</span>`
        : "";
}

function installCardHtml(a, st) {
  const isUpgrade = !!(a.installed && a.updateAvailable);
  if (a.installed && !isUpgrade) return `<div>${esc(a.kind)} ${Workbench.rollbackButton(a)}</div>`;
  const targetVer = a.latestVersion ?? a.version;
  const loginBtn =
    a.login && (isUpgrade || st?.code === 0)
      ? `<button type="button" class="ghost" data-login-kind="${esc(a.kind)}">打开登录窗口</button>`
      : "";
  const icon = isUpgrade ? INFO_SVG : WARN_SVG;
  const title = isUpgrade
    ? `${esc(a.kind)} 有新版本 ${esc(targetVer)}（当前 ${esc(a.installedVersion ?? a.version)}）`
    : `${esc(a.kind)} 未安装`;
  const detail =
    a.distKind === "binary" || !a.pkg
      ? `将下载官方预编译程序 <code>${esc(a.kind)}@${esc(targetVer)}</code>（仅在注册表提供摘要时校验 SHA256，无需 npm）${isUpgrade ? "；升级后新群或重连成员生效" : ""}`
      : `将精确${isUpgrade ? "升级" : "安装"} <code>${esc(a.pkg)}@${esc(targetVer)}</code>（需本机 Node.js/npm）${isUpgrade ? "；升级后新群或重连成员生效" : ""}`;
  const btnText = st?.running
    ? isUpgrade ? "升级中…" : "安装中…"
    : isUpgrade ? "一键升级" : "一键安装";
  return (
    `<div class="ih-head">${icon}<span>${title}</span>${installStatusHtml(st, isUpgrade)}</div>` +
    `<div class="ih-detail">${detail}</div>` +
    `<div class="ih-actions"><button type="button" class="ghost" data-install-kind="${esc(a.kind)}"${st?.running ? " disabled" : ""}>${btnText}</button>${loginBtn}${Workbench.rollbackButton(a)}</div>`
  );
}

/* 建群表单的成员应用选中了未安装/可升级项时：精确版本一键安装/升级 + 登录窗口 */
const installUi = Object.create(null);

async function installAgent(agent) {
  const { kind, latestVersion, updateAvailable } = agent;
  if (installUi[kind]?.running) return;
  const action = updateAvailable ? "升级" : "安装";
  const params = new URLSearchParams();
  if (latestVersion) params.set("version", latestVersion);
  if (updateAvailable) params.set("upgrade", "1");
  const endpoint = "/api/agents/" + encodeURIComponent(kind) + "/install";
  const render = () => { renderAgentHint(); syncGfInstallHint(); };
  installUi[kind] = { running: true };
  render();
  try {
    await post(endpoint + "?" + params);
    let status;
    do {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      status = await api(endpoint + "/status");
    } while (status.running);
    installUi[kind] = status;
    if (status.code !== 0 || !status.installed) throw new Error(status.lines?.at(-1) ?? "未找到已安装的应用");
    await loadAgentKinds();
    const current = state.agents.find((item) => item.kind === kind);
    if (updateAvailable && current?.installedVersion !== latestVersion) throw new Error("未检测到目标版本");
    showBanner(kind + " " + action + "完成。" + (updateAvailable ? "新建或重连成员时生效。" : ""), "ok");
  } catch (e) {
    installUi[kind] = { running: false, code: -1 };
    showBanner(action + "未完成：" + e.message);
  } finally {
    render();
  }
}

function syncGfInstallHint() {
  const host = $("#gf-install-hint");
  $("#gf-create").disabled = !!state.creating || state.newForm.members.some((m) =>
    !state.agents.some((a) => a.kind === m.appId && a.installed));
  if (!host) return;
  const targets = [...new Set(state.newForm.members.map((m) => m.appId))].filter((k) => {
    const a = state.agents.find((x) => x.kind === k);
    return a && (a.installed === false || a.updateAvailable || a.rollbackVersion);
  });
  if (targets.length === 0) { host.hidden = true; host.innerHTML = ""; return; }
  host.hidden = false;
  host.innerHTML = targets
    .map((k) => installCardHtml(state.agents.find((x) => x.kind === k), installUi[k]))
    .join("");
  for (const b of host.querySelectorAll("[data-install-kind]")) {
    const agent = state.agents.find((a) => a.kind === b.dataset.installKind);
    b.addEventListener("click", () => installAgent(agent));
  }
  for (const b of host.querySelectorAll("[data-login-kind]")) {
    b.addEventListener("click", async () => {
      try {
        const r = await post(`/api/agents/${b.dataset.loginKind}/login`);
        showBanner(`已打开登录终端窗口。${r.note ?? ""}`);
      } catch (e) { showBanner(`打开登录窗口失败：${e.message}`); }
    });
  }
}

function renderNewFormMembers() {
  const el = $("#gf-members");
  el.innerHTML = state.newForm.members
    .map(
      (m, i) => `
    <div class="participant-row">
      <span class="participant-index">成员 ${i + 1}</span>
      <select aria-label="成员 ${i+1} 的应用" data-idx="${i}" data-field="appId">
        ${agentOptionsHtml(m.appId)}
      </select>
      <input data-idx="${i}" data-field="label" aria-label="成员 ${i+1} 的显示名" type="text" class="member-label" placeholder="显示名（可空）" value="${esc(m.label ?? "")}" />
      <input data-idx="${i}" data-field="role" aria-label="成员 ${i+1} 的角色" maxlength="2000" type="text" class="role-input" placeholder="角色与职责（可选）" value="${esc(m.role)}" />
      <input data-idx="${i}" data-field="envRaw" aria-label="成员 ${i+1} 的模拟参数" type="text" class="member-env" ${m.appId === "mock" ? "" : "hidden"} placeholder="模拟参数 JSON（可选）" value="${esc(m.envRaw ?? "")}" />
      <button type="button" class="ghost" data-remove="${i}">移除</button>
    </div>`,
    )
    .join("");
  for (const sel of el.querySelectorAll("select[data-field]")) {
    sel.addEventListener("change", () => {
      state.newForm.members[Number(sel.dataset.idx)].appId = sel.value;
      sel.parentElement.querySelector(".member-env").hidden = sel.value !== "mock";
      syncGfInstallHint();
    });
  }
  for (const inp of el.querySelectorAll("input[data-field]")) {
    inp.addEventListener("input", () => {
      state.newForm.members[Number(inp.dataset.idx)][inp.dataset.field] = inp.value;
    });
  }
  for (const b of el.querySelectorAll("[data-remove]")) {
    b.addEventListener("click", () => {
      state.newForm.members.splice(Number(b.dataset.remove), 1);
      renderNewFormMembers();
    });
  }
  syncGfInstallHint();
}

/** 异步目录就绪后原地刷新已打开的新建表单成员下拉，不破坏输入框焦点与已有文本 */
function refreshNewFormAgentSelects() {
  const form = $("#new-form");
  const el = $("#gf-members");
  if (!form || form.hidden || !el) return;
  for (const sel of el.querySelectorAll("select[data-field]")) {
    const m = state.newForm.members[Number(sel.dataset.idx)];
    if (!m) continue;
    sel.innerHTML = agentOptionsHtml(m.appId);
    if (state.agents.some((a) => a.kind === m.appId)) sel.value = m.appId;
  }
  syncGfInstallHint();
}

function showNewForm() {
  clearTimeout(state.timer);
  state.request++;
  state.switching = false;
  $("#load-status").hidden = true;
  $("#view").inert = false;
  $("#empty").hidden = true;
  $("#view").hidden = true;
  $("#new-form").hidden = false;
  if (state.newForm.members.length === 0) {
    state.newForm.members.push({ appId: "mock", label: "", envRaw: "" });
    state.newForm.members.push({ appId: "mock", label: "", envRaw: "" });
  }
  renderNewFormMembers();
  if (!state.agentsLoaded) loadAgentKinds().catch(() => {});
}

async function pickDirectory() {
  // DSH 形态：插件 client 在顶层主帧挂了 __AGENT_CHAT_PICK__（preload 桥只注入顶层
  // 主帧，主进程只接受 mainFrame 发起）——同源直调代弹。无桥（桌面版/独立浏览器）
  // reject → 走原 HTTP 路径；resolve null = 用户取消，不回退网页选择器。
  try {
    const top = window.top;
    if (top && top !== window && typeof top.__AGENT_CHAT_PICK__ === "function") {
      const p = await top.__AGENT_CHAT_PICK__(state.newForm.cwd || undefined);
      if (p) { state.newForm.cwd = p; $("#gf-cwd").value = p; }
      return;
    }
  } catch { /* 无桥/桥异常 → 原路径 */ }
  try {
    const d = await api("/api/fs/native-pick", { method: "POST", timeoutMs: 600_000 });
    if (d.path) { state.newForm.cwd = d.path; $("#gf-cwd").value = d.path; return; }
  } catch { /* 原生选择器不可用 → 网页选择器 */ }
  state.pickerDir = state.newForm.cwd || "";
  $("#pk-overlay").hidden = false;
  renderPicker();
}

async function renderPicker() {
  const list = $("#pk-list");
  list.innerHTML = `<p class="muted">加载中……</p>`;
  try {
    const q = state.pickerDir ? `?dir=${encodeURIComponent(state.pickerDir)}` : "";
    const d = await api(`/api/fs/list${q}`);
    state.pickerParent = d.parent;
    $("#pk-path").textContent = d.dir || "此电脑（选择盘符）";
    $("#pk-up").disabled = !d.parent;
    list.innerHTML = d.dirs.length
      ? d.dirs.map((x) => `<button type="button" class="pk-item" data-go="${esc(x.path)}">${FOLDER_ICON}<span>${esc(x.name)}</span></button>`).join("")
      : `<p class="muted" style="padding:8px 12px">（没有子目录）</p>`;
    for (const b of list.querySelectorAll("[data-go]")) {
      b.addEventListener("click", () => { state.pickerDir = b.dataset.go; renderPicker(); });
    }
    $("#pk-ok").disabled = !state.pickerDir;
  } catch (err) {
    list.innerHTML = `<p class="muted">目录读取失败：${esc(err.message)}</p>`;
    $("#pk-up").disabled = true;
    $("#pk-ok").disabled = true;
  }
}

async function createGroup() {
  const name = $("#gf-name").value.trim();
  const cwd = state.newForm.cwd.trim();
  if (!name) { showBanner("群名称不能为空"); return; }
  if (!cwd) { showBanner("请先选择工作目录"); return; }
  const members = [];
  for (const m of state.newForm.members) {
    let env;
    if (m.appId === "mock" && m.envRaw?.trim()) {
      try { env = JSON.parse(m.envRaw); } catch { showBanner(`成员 ${m.label || m.appId} 的 env 不是合法 JSON`); return; }
    }
    members.push({ appId: m.appId, label: m.label?.trim() || undefined, role: m.role?.trim(), env });
  }
  if (state.creating || $("#gf-create").disabled) return;
  const request = state.request;
  state.creating = true;
  $("#gf-create").disabled = true;
  $("#gf-create").textContent = "正在检查接入…";
  try {
    // 创建含接入检查（成员连接立即建立），真适配器冷启动可超 10s——放宽到 90s
    const r = await post("/api/groups", { name, cwd, members }, { timeoutMs: 90_000 });
    if (state.request !== request || $("#new-form").hidden) { await refreshList(); return; }
    showBanner(`群「${name}」已创建，请查看各成员接入状态。`, "ok");
    state.newForm = { cwd: "", members: [] };
    $("#gf-name").value = "";
    $("#gf-cwd").value = "";
    await refreshList();
    await openGroup(r.record.id);
    $("#composer")?.focus();
  } catch (err) { showBanner(`创建失败：${err.message}`); }
  finally {
    state.creating = false;
    $("#gf-create").textContent = "创建并检查接入";
    syncGfInstallHint();
  }
}

/* ---------------- 启动 ---------------- */

async function main() {
  $("#btn-new").addEventListener("click", showNewForm);
  $("#gf-cancel").addEventListener("click", () => {
    $("#new-form").hidden = true;
    $("#empty").hidden = state.currentId ? true : false;
    $("#view").hidden = !state.currentId;
    if (!state.currentId && asideFolded === "1") { asideFolded = "0"; applyAsideFold(); }
    schedulePoll();
  });
  $("#gf-pick").addEventListener("click", pickDirectory);
  $("#pk-cancel").addEventListener("click", () => { $("#pk-overlay").hidden = true; });
  $("#pk-up").addEventListener("click", () => { if (state.pickerParent) { state.pickerDir = state.pickerParent; renderPicker(); } });
  $("#pk-ok").addEventListener("click", () => {
    if (!state.pickerDir) return;
    state.newForm.cwd = state.pickerDir;
    $("#gf-cwd").value = state.pickerDir;
    $("#pk-overlay").hidden = true;
  });
  $("#gf-add-member").addEventListener("click", () => {
    state.newForm.members.push({ appId: "mock", label: "", envRaw: "" });
    renderNewFormMembers();
  });
  const bindRefreshAgents = (sel) => {
    const btn = $(sel);
    if (!btn) return;
    btn.addEventListener("click", async () => {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "检查中…";
      try {
        const result = await loadAgentKinds(true);
        if (result.registryRefreshed === false) {
          showBanner("无法连接 ACP 注册表，当前显示上次获取的目录。");
          return;
        }
        const updates = state.agents.filter((a) => a.installed && a.updateAvailable).length;
        showBanner(
          updates > 0 ? `已刷新目录：发现 ${updates} 个可用更新。` : "已检查 ACP 注册表，未发现可用更新。",
          "ok",
        );
      } catch {
        showBanner("刷新应用目录失败，请稍后重试。");
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });
  };
  bindRefreshAgents("#gf-refresh-agents");
  bindRefreshAgents("#am-refresh-agents");
  $("#gf-create").addEventListener("click", createGroup);
  $("#stop-turn").addEventListener("click", stopTurn);
  $("#board").addEventListener("scroll", () => { $("#latest").hidden = atBottom($("#board")); });
  $("#board").addEventListener("click", (e) => {
    const ref = e.target.closest("[data-ref]");
    if (ref) document.getElementById("msg-" + ref.dataset.ref)?.focus();
  });
  $("#latest").addEventListener("click", () => { $("#board").scrollTop = $("#board").scrollHeight; });
  $("#composer").addEventListener("input", (e) => {
    if (state.currentId) state.drafts.set(state.currentId, e.target.value);
    updateComposer();
  });
  $("#btn-send").addEventListener("click", sendComposer);
  $("#composer").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !e.repeat) { e.preventDefault(); sendComposer(); }
  });
  $("#am-add").addEventListener("click", addMember);
  // 解散群组：静态元素只在启动时绑一次（头部旧位置已移除，动作归入成员侧栏底部）
  $("#btn-del-group").addEventListener("click", async () => {
    const r = state.record;
    if (!r) return;
    if (!(await uiConfirm(`解散群组「${r.name}」？本地记录与板面一并删除。`))) return;
    try {
      await api(`/api/groups/${r.id}`, { method: "DELETE" });
      state.drafts.delete(r.id);
      if (state.currentId !== r.id || state.switching) { await refreshList(); return; }
      clearTimeout(state.timer);
      state.request++;
      state.currentId = null;
      state.record = null;
      state.board = [];
      try { sessionStorage.removeItem("wbLastGroup"); } catch {}
      $("#view").hidden = true;
      $("#empty").hidden = false;
      refreshList().catch(() => {});
    } catch (err) { showBanner(`删除失败：${err.message}`); }
  });
  initLayoutToggles();
  // 列表先行：首屏不被 /api/agents 挡住（该接口首调含 registry CDN 拉取，CN 网络动辄数秒）；
  // agents 目录只喂新建群/拉人下拉与安装提示，并行加载即可（内部自带 mock 兜底）
  renderAgentSelect();
  const listP = refreshList();
  loadAgentKinds().catch(() => showBanner("应用目录暂不可用，可使用模拟成员或点击检查更新重试。"));
  await listP;
  // 支持 /groups?id=... 直达；否则恢复上次查看的群（已删则不恢复）
  const wanted = new URLSearchParams(location.search).get("id");
  if (wanted && state.groups.some((g) => g.id === wanted)) await openGroup(wanted);
  else {
    let last = null;
    try { last = sessionStorage.getItem("wbLastGroup"); } catch {}
    if (last && state.groups.some((g) => g.id === last)) await openGroup(last);
  }
  setInterval(() => {
    if (!state.currentId && !document.hidden) refreshList().catch(() => {});
  }, 5000);
}

main().catch((err) => {
  showBanner(`初始化失败：${err.message}（10 秒后自动重试）`);
  setTimeout(() => location.reload(), 10_000);
});

/* 面板切换胶囊：嵌入 DSH 面板（shell 容器）时 postMessage 驱动 tab 切换；
   独立运行（桌面版/CLI）时照常页面导航 */
(function () {
  var here = document.body.classList.contains("disc") ? "disc" : "groups";
  document.querySelectorAll(".page-switch button").forEach(function (b) {
    b.addEventListener("click", function () {
      var target = b.dataset.page;
      if (target === here) return;
      if (window.parent !== window) {
        try {
          window.parent.postMessage({ type: "agent-chat-tab", tab: target }, location.origin);
          return;
        } catch (e) { /* 回退导航 */ }
      }
      location.href = target === "groups" ? "/groups" : "/";
    });
  });
})();
