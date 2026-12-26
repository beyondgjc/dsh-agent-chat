/* 两页共用的展示与交互。所有模型原文只作为文本，不解析 HTML、外链或指令。 */
"use strict";
const Workbench = (() => {
  function escape(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function markdown(text, mentions = []) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const inline = (line) => line.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|@[^\s，。！？、：；]+)/g)
      .map((part, index) => {
        if (index % 2 === 0) return escape(part);
        if (part.startsWith("`")) return "<code>" + escape(part.slice(1, -1)) + "</code>";
        if (part.startsWith("**")) return "<strong>" + escape(part.slice(2, -2)) + "</strong>";
        return mentions.includes(part.slice(1)) ? '<span class="at">' + escape(part) + "</span>" : escape(part);
      }).join("");
    const row = (line, tag) => "<tr>" + line.trim().slice(1, -1).split("|")
      .map((c) => "<" + tag + ">" + inline(c.trim()) + "</" + tag + ">").join("") + "</tr>";
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("```")) {
        const lang = line.slice(3).trim();
        const code = [];
        while (++i < lines.length && !lines[i].startsWith("```")) code.push(lines[i]);
        out.push('<div class="code-block"><div>' + escape(lang || "代码") +
          '<button class="ghost" type="button" data-copy-code>复制代码</button></div><pre><code>' +
          escape(code.join("\n")) + "</code></pre></div>");
      } else if (/^\|.*\|\s*$/.test(line) && /^\|[\s:|-]*---[\s:|-]*\|\s*$/.test(lines[i + 1] ?? "")) {
        out.push('<div class="md-table"><table><thead>' + row(line, "th") + "</thead><tbody>");
        i++;
        while (/^\|.*\|\s*$/.test(lines[i + 1] ?? "")) out.push(row(lines[++i], "td"));
        out.push("</tbody></table></div>");
      } else if (/^#{1,6} /.test(line)) {
        out.push("<h4>" + inline(line.replace(/^#+ /, "")) + "</h4>");
      } else if (line.startsWith("> ")) {
        out.push("<blockquote>" + inline(line.slice(2)) + "</blockquote>");
      } else if (line.trim()) {
        out.push("<div>" + inline(line.replace(/^[-*] /, "• ")) + "</div>");
      } else if (i && lines[i - 1]) out.push('<div class="paragraph-break"></div>');
    }
    return out.join("");
  }

  function mergeBoard(previous, incoming) {
    const items = new Map(previous.map((m) => [m.seq, m]));
    for (const m of incoming) if (Number.isSafeInteger(m.seq) && m.seq > 0) items.set(m.seq, m);
    return Array.from(items.values()).sort((a, b) => a.seq - b.seq);
  }

  function budget(record) {
    const b = record.budget;
    const used = (kind) => b.entries.filter((e) => e.kind === kind).length;
    const normal = used("normal"), fix = used("fix"), extra = used("extra");
    const n = record.participants.length;
    const cost = n === 1 ? 1 : n * 3;
    const available = Math.max(0, b.normalTotal - 1 - normal) + Math.max(0, (b.extraTotal ?? 0) - extra);
    return { normal, fix, extra, cost, shortfall: Math.max(0, cost - available) };
  }

  function confirm(message) {
    return new Promise((resolve) => {
      const dialog = document.createElement("dialog");
      dialog.className = "uiconfirm-panel";
      dialog.setAttribute("aria-labelledby", "confirm-text");
      dialog.innerHTML = '<form method="dialog"><div id="confirm-text" class="uiconfirm-msg">' + escape(message) +
        '</div><div class="pk-actions"><button autofocus value="cancel" class="ghost">取消</button>' +
        '<button value="yes" class="primary">确定</button></div></form>';
      dialog.addEventListener("close", () => { dialog.remove(); resolve(dialog.returnValue === "yes"); }, { once: true });
      document.body.appendChild(dialog);
      dialog.showModal();
    });
  }

  function rollbackButton(a) {
    if (!a.installed || !a.rollbackVersion) return "";
    return '<button type="button" class="ghost" data-revert="' + escape(a.kind) +
      '" data-version="' + escape(a.rollbackVersion) + '">回退至 ' + escape(a.rollbackVersion) + '</button>';
  }

  function init({ refresh, post, notify, visibility }) {
    const narrow = matchMedia("(max-width: 680px)");
    const compact = matchMedia("(max-width: 830px)");
    function closeDrawers() {
      if (narrow.matches && !document.body.classList.contains("aside-folded"))
        document.querySelector("#btn-aside")?.click();
      if (compact.matches && document.querySelector("#view:not(.roster-folded) #btn-roster"))
        document.querySelector("#btn-roster").click();
    }
    narrow.addEventListener("change", closeDrawers);
    compact.addEventListener("change", closeDrawers);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      if (!document.querySelector("#pk-overlay").hidden) document.querySelector("#pk-cancel").click();
      else closeDrawers();
    });
    document.addEventListener("click", async (e) => {
      if (e.target.closest(".disc-item, #btn-new")) closeDrawers();
      const b = e.target.closest("button");
      if (!b) return;
      if (b.hasAttribute("data-copy-code")) {
        try {
          await navigator.clipboard.writeText(b.closest(".code-block").querySelector("code").textContent);
          b.textContent = "已复制";
          setTimeout(() => { b.textContent = "复制代码"; }, 1600);
        } catch { notify("无法写入剪贴板，请选中代码手动复制。"); }
      }
      if (b.dataset.revert) {
        const { revert, version } = b.dataset;
        if (!(await confirm("将 " + revert + " 回退到 " + version + "？新建或重连会话时生效。"))) return;
        b.disabled = true;
        try {
          const result = await post("/api/agents/" + encodeURIComponent(revert) + "/rollback?version=" + encodeURIComponent(version));
          notify(revert + " 已回退至 " + result.installedVersion, "ok");
          await refresh();
        } catch (error) { notify(error.message); }
        finally { b.disabled = false; }
      }
    });
    window.addEventListener("message", (e) => {
      if (e.source === window.parent && e.origin === location.origin && e.data?.type === "agent-chat-visible") {
        visibility(e.data.visible === true);
      }
    });
    const theme = (value) => {
      if (!["paper", "signal"].includes(value)) return;
      document.documentElement.dataset.theme = value;
      for (const b of document.querySelectorAll(".theme-switch button"))
        b.setAttribute("aria-pressed", String(b.id === "theme-" + value));
    };
    window.addEventListener("storage", (e) => { if (e.key === "wb-theme") theme(e.newValue); });
    // iframe 不继承宿主变量。只读同源的外观令牌，保留用户手动选择的相反主题。
    try {
      if (window.top !== window) {
        const host = window.top.document.documentElement;
        const root = document.documentElement;
        const tokens = { "--bg": "bg-base", "--panel": "bg-layer-1", "--panel-2": "bg-module-platform",
          "--text": "label-primary", "--muted": "label-secondary", "--line": "border-l2", "--line-strong": "border-l4" };
        const sync = () => {
          const styles = getComputedStyle(host);
          const base = styles.getPropertyValue("--dsw-alias-bg-base").trim();
          if (!base) return;
          const dark = host.dataset.theme === "dark" || styles.colorScheme === "dark" ||
            (base.startsWith("rgb") && Number(base.match(/\d+/)?.[0]) < 110);
          const mode = dark ? "signal" : "paper";
          if (!localStorage.getItem("wb-theme") && root.dataset.theme !== mode) theme(mode);
          for (const [key, token] of Object.entries(tokens)) {
            const value = styles.getPropertyValue("--dsw-alias-" + token).trim();
            if (value && root.dataset.theme === mode) root.style.setProperty(key, value);
            else root.style.removeProperty(key);
          }
        };
        const observer = new MutationObserver(sync);
        observer.observe(host, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
        observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
        window.addEventListener("pagehide", () => observer.disconnect(), { once: true });
        sync();
      }
    } catch { /* 独立工作台和隔离存储使用本地主题 */ }
  }

  return { escape, markdown, mergeBoard, budget, confirm, rollbackButton, init };
})();