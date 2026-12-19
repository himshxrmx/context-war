"use strict";
// Context War workbench. Plain browser JavaScript, no dependencies.
// All rendering of user text goes through esc() or textContent.

(function () {
  const API = "/api/context-war";
  const STORE_KEY = "cw.case.v1";
  const MAX_DOCS = 200;
  const MAX_EVIDENCE = 5;
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const DOC_TYPES = [
    ["", "Type not set"],
    ["policy", "Policy (final)"],
    ["draft policy", "Draft policy"],
    ["official record", "Official record"],
    ["correction", "Official correction"],
    ["message", "Message or claim"],
    ["other", "Other"],
  ];

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ---------------------------------------------------------------- state
  let state = { caseId: "", question: "", docs: [] }; // docs: [{ id, type, text }]
  let expected = null; // expected answer, only while an unedited example is loaded
  let examples = [];
  let mode = "form";
  let lastRun = null; // { request, response, ms }
  let batch = null; // { items: [{ request, expected, response, ms, error }], done, running }

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ state, expected }));
    } catch (_) {
      /* storage full or disabled: the workbench still works */
    }
  }
  function restore() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return false;
      const v = JSON.parse(raw);
      if (v && v.state && Array.isArray(v.state.docs)) {
        state = {
          caseId: String(v.state.caseId || ""),
          question: String(v.state.question || ""),
          docs: v.state.docs.map((d) => ({ id: String(d.id || ""), type: String(d.type || ""), text: String(d.text || "") })),
        };
        expected = v.expected || null;
        return true;
      }
    } catch (_) {}
    return false;
  }
  function edited() {
    if (expected) formNotice("");
    expected = null;
    save();
  }

  // ---------------------------------------------------------------- ids
  function nextId() {
    let max = 0;
    for (const d of state.docs) {
      const m = /^D(\d+)$/i.exec(d.id.trim());
      if (m) max = Math.max(max, Number(m[1]));
    }
    return "D" + (max + 1);
  }

  // ---------------------------------------------------------------- request building
  function buildRequest() {
    const body = {};
    if (state.caseId.trim()) body.case_id = state.caseId.trim();
    body.question = state.question.trim();
    body.documents = state.docs.map((d) => {
      const o = { id: d.id.trim(), text: d.text.trim() };
      if (d.type) o.type = d.type;
      return o;
    });
    return body;
  }

  function validate() {
    const errs = [];
    const fields = [];
    if (!state.question.trim()) {
      errs.push("Enter the question, for example which student and which drive.");
      fields.push("question");
    }
    if (!state.docs.length) errs.push("Add at least one document.");
    if (state.docs.length > MAX_DOCS) errs.push("A case can have at most " + MAX_DOCS + " documents; this one has " + state.docs.length + ".");
    const seen = new Map();
    state.docs.forEach((d, i) => {
      const id = d.id.trim();
      if (!id) {
        errs.push("Document " + (i + 1) + " has no ID.");
        fields.push("id-" + i);
      } else if (seen.has(id)) {
        errs.push("ID " + id + " is used twice (documents " + (seen.get(id) + 1) + " and " + (i + 1) + "). IDs must be unique.");
        fields.push("id-" + i);
      } else seen.set(id, i);
      if (!d.text.trim()) {
        errs.push("Document " + (id || i + 1) + " has no text.");
        fields.push("text-" + i);
      }
    });
    return { errs, fields };
  }

  function showErrors(list, fields) {
    const el = $("errors");
    document.querySelectorAll("[aria-invalid]").forEach((n) => n.removeAttribute("aria-invalid"));
    if (!list.length) {
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    el.innerHTML = list.slice(0, 6).map((e) => "<li>" + esc(e) + "</li>").join("") + (list.length > 6 ? "<li>And " + (list.length - 6) + " more.</li>" : "");
    el.hidden = false;
    for (const f of fields || []) {
      const n = f === "question" ? $("question") : document.querySelector('[data-field="' + f + '"]');
      if (n) n.setAttribute("aria-invalid", "true");
    }
  }

  // ---------------------------------------------------------------- textarea sizing
  function fit(t) {
    if (!t.offsetParent) return; // hidden: no layout to measure
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight + 2, 320) + "px";
  }
  document.addEventListener("input", (e) => {
    if (e.target.matches && e.target.matches("#doc-list textarea, #question")) fit(e.target);
  });

  // ---------------------------------------------------------------- form rendering
  function renderForm() {
    $("case-id").value = state.caseId;
    $("question").value = state.question;
    renderDocs();
    fit($("question"));
  }

  function renderDocs() {
    const list = $("doc-list");
    const n = state.docs.length;
    $("doc-count").textContent = n === 1 ? "1 document" : n + " documents";
    if (!n) {
      list.innerHTML = '<div class="empty-docs">No documents yet. Use Add document, Paste many, or Import file.</div>';
      return;
    }
    list.innerHTML = state.docs
      .map((d, i) => {
        const opts = DOC_TYPES.map(([v, l]) => '<option value="' + esc(v) + '"' + (v === d.type ? " selected" : "") + ">" + esc(l) + "</option>").join("");
        return (
          '<div class="doc-edit" data-i="' + i + '">' +
          '<div class="meta">' +
          '<input type="text" aria-label="Document ' + (i + 1) + ' ID" data-field="id-' + i + '" data-k="id" value="' + esc(d.id) + '" spellcheck="false" autocomplete="off">' +
          '<select aria-label="Document ' + (i + 1) + ' type" data-k="type">' + opts + "</select>" +
          '<button class="btn btn-small btn-text btn-danger" type="button" data-remove="' + i + '">Remove</button>' +
          "</div>" +
          '<textarea aria-label="Document ' + (i + 1) + ' text" data-field="text-' + i + '" data-k="text" rows="2">' + esc(d.text) + "</textarea>" +
          "</div>"
        );
      })
      .join("");
    list.querySelectorAll("textarea").forEach(fit);
  }

  // event delegation for the document list
  $("doc-list").addEventListener("input", (e) => {
    const t = e.target;
    const row = t.closest(".doc-edit");
    if (!row || !t.dataset.k) return;
    state.docs[Number(row.dataset.i)][t.dataset.k] = t.value;
    if (t.getAttribute("aria-invalid")) t.removeAttribute("aria-invalid");
    edited();
  });
  $("doc-list").addEventListener("change", (e) => {
    const t = e.target;
    const row = t.closest(".doc-edit");
    if (!row || t.dataset.k !== "type") return;
    state.docs[Number(row.dataset.i)].type = t.value;
    edited();
  });
  $("doc-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-remove]");
    if (!b) return;
    state.docs.splice(Number(b.dataset.remove), 1);
    edited();
    renderDocs();
  });

  $("case-id").addEventListener("input", (e) => {
    state.caseId = e.target.value;
    edited();
  });
  $("question").addEventListener("input", (e) => {
    state.question = e.target.value;
    e.target.removeAttribute("aria-invalid");
    edited();
  });
  $("add-doc").addEventListener("click", () => {
    state.docs.push({ id: nextId(), type: "", text: "" });
    edited();
    renderDocs();
    const areas = document.querySelectorAll("#doc-list textarea");
    if (areas.length) areas[areas.length - 1].focus();
  });

  // ---------------------------------------------------------------- paste many
  const ID_LINE = /^\s*\[?([A-Za-z]{0,6}[-_]?\d{1,5})\]?\s*[:.)\-]\s+(.*)$/;

  /** Parse free text into documents. Returns [{id|null, text}]. */
  function parseText(text) {
    const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
    const nonEmpty = lines.filter((l) => l.trim());
    const withId = nonEmpty.filter((l) => ID_LINE.test(l));
    const out = [];
    if (nonEmpty.length && withId.length >= Math.ceil(nonEmpty.length / 2)) {
      // ID-prefixed lines start documents; other lines continue the previous one
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = ID_LINE.exec(l);
        if (m) out.push({ id: m[1], text: m[2].trim() });
        else if (out.length) out[out.length - 1].text += " " + l.trim();
        else out.push({ id: null, text: l.trim() });
      }
    } else {
      for (const block of String(text).replace(/\r\n?/g, "\n").split(/\n\s*\n/)) {
        const t = block.replace(/\s*\n\s*/g, " ").trim();
        if (t) out.push({ id: null, text: t });
      }
    }
    return out;
  }

  function addParsed(items, replace) {
    if (replace) state.docs = [];
    let added = 0;
    for (const it of items) {
      const id = it.id && String(it.id).trim() ? String(it.id).trim() : nextId();
      state.docs.push({ id, type: normaliseType(it.type), text: String(it.text || "").trim() });
      added++;
    }
    edited();
    renderDocs();
    return added;
  }

  function normaliseType(t) {
    if (!t) return "";
    const v = String(t).toLowerCase().trim();
    for (const [key] of DOC_TYPES) if (key && v === key) return key;
    if (/draft/.test(v)) return "draft policy";
    if (/polic|rule|criteria/.test(v)) return "policy";
    if (/correct|errat|revis|amend/.test(v)) return "correction";
    if (/messag|email|chat|claim|post|whatsapp|telegram|declar/.test(v)) return "message";
    if (/record|transcript|registrar|official|report|exam/.test(v)) return "official record";
    return "other";
  }

  $("open-bulk").addEventListener("click", () => {
    $("bulk").hidden = false;
    $("bulk-text").focus();
  });
  $("bulk-cancel").addEventListener("click", () => {
    $("bulk").hidden = true;
    $("bulk-text").value = "";
  });
  $("bulk-add").addEventListener("click", () => {
    const items = parseText($("bulk-text").value);
    if (!items.length) {
      showErrors(["Nothing to add: the paste box is empty."]);
      return;
    }
    addParsed(items, $("bulk-replace").checked);
    showErrors([]);
    $("bulk").hidden = true;
    $("bulk-text").value = "";
    $("bulk-replace").checked = false;
  });

  // ---------------------------------------------------------------- JSON view
  function syncJsonFromState() {
    $("json-text").value = JSON.stringify(buildRequest(), null, 2);
    $("json-status").textContent = "";
  }
  /** Accepts the same shapes as the API: case_id/caseId, documents/docs/records, list or {id: text} map. */
  function caseFromObject(obj) {
    if (Array.isArray(obj)) return { caseId: "", question: "", docs: docsFrom(obj) };
    if (!obj || typeof obj !== "object") throw new Error("Expected a JSON object.");
    const inner = ["case", "input", "payload", "request"].map((k) => obj[k]).find((v) => v && typeof v === "object" && !Array.isArray(v));
    const o = inner && !pickDocs(obj) ? Object.assign({}, obj, inner) : obj;
    const docs = pickDocs(o);
    if (!docs) throw new Error('No documents found. Use a "documents" list of {"id", "text"} objects.');
    const cid = ["case_id", "caseId", "id"].map((k) => o[k]).find((v) => typeof v === "string" || typeof v === "number");
    const q = ["question", "query", "prompt"].map((k) => o[k]).find((v) => typeof v === "string");
    return { caseId: cid == null ? "" : String(cid), question: q || "", docs: docsFrom(docs) };
  }
  function pickDocs(o) {
    for (const k of ["documents", "docs", "records", "packet"]) if (o[k] && typeof o[k] === "object") return o[k];
    return null;
  }
  function docsFrom(v) {
    if (Array.isArray(v)) {
      return v.map((d, i) => {
        if (typeof d === "string") {
          const m = ID_LINE.exec(d);
          return m ? { id: m[1], type: "", text: m[2] } : { id: "D" + (i + 1), type: "", text: d };
        }
        const id = ["id", "doc_id", "docId", "document_id", "record_id"].map((k) => d[k]).find((x) => x != null && x !== "");
        const text = ["text", "content", "body", "contents"].map((k) => d[k]).find((x) => typeof x === "string");
        return { id: id == null ? "D" + (i + 1) : String(id), type: normaliseType(d.type || d.kind || d.category), text: text || "" };
      });
    }
    return Object.keys(v).map((k) => {
      const d = v[k];
      if (typeof d === "string") return { id: k, type: "", text: d };
      const text = ["text", "content", "body"].map((x) => d && d[x]).find((x) => typeof x === "string");
      return { id: k, type: normaliseType(d && (d.type || d.kind)), text: text || "" };
    });
  }

  $("json-format").addEventListener("click", () => {
    try {
      $("json-text").value = JSON.stringify(JSON.parse($("json-text").value), null, 2);
      $("json-status").textContent = "Valid JSON.";
    } catch (e) {
      $("json-status").textContent = "Not valid JSON: " + e.message;
    }
  });
  $("json-apply").addEventListener("click", () => applyJson(true));
  function applyJson(switchToForm) {
    try {
      const c = caseFromObject(JSON.parse($("json-text").value));
      state = c;
      edited();
      renderForm();
      $("json-status").textContent = "Applied " + c.docs.length + " documents.";
      if (switchToForm) setMode("form");
      return true;
    } catch (e) {
      $("json-status").textContent = "Could not apply: " + String(e.message).replace(/\.?$/, ".");
      return false;
    }
  }

  // ---------------------------------------------------------------- tabs
  function setMode(m) {
    if (mode === "json" && m !== "json") {
      // keep JSON edits when leaving the tab, if they parse
      const before = JSON.stringify(buildRequest(), null, 2);
      if ($("json-text").value.trim() && $("json-text").value !== before) {
        if (!applyJson(false)) {
          $("json-status").textContent += " Fix the JSON or press Format before leaving this tab.";
          return;
        }
      }
    }
    mode = m;
    for (const name of ["form", "json", "import"]) {
      $("tab-" + name).setAttribute("aria-selected", String(name === m));
      $("view-" + name).hidden = name !== m;
    }
    if (m === "json") syncJsonFromState();
    if (m === "form") renderForm();
  }
  for (const name of ["form", "json", "import"]) $("tab-" + name).addEventListener("click", () => setMode(name));

  // ---------------------------------------------------------------- file import
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') {
          field += '"';
          i++;
        } else if (c === '"') q = false;
        else field += c;
      } else if (c === '"') q = true;
      else if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else field += c;
    }
    if (field || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((r) => r.some((x) => x.trim()));
  }

  function importCsv(text) {
    const rows = parseCsv(text.replace(/^\uFEFF/, ""));
    if (rows.length < 2) throw new Error("The CSV needs a header row and at least one document row.");
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const iId = head.findIndex((h) => ["id", "doc_id", "document_id", "record_id"].includes(h));
    const iText = head.findIndex((h) => ["text", "content", "body", "document", "record"].includes(h));
    const iType = head.findIndex((h) => ["type", "kind", "category"].includes(h));
    if (iText < 0) throw new Error('The CSV header must have a "text" column (and ideally "id"). Found: ' + rows[0].join(", "));
    return rows.slice(1).map((r) => ({ id: iId >= 0 ? (r[iId] || "").trim() : null, type: iType >= 0 ? r[iType] : "", text: (r[iText] || "").trim() }));
  }

  function importStatus(msg, ok) {
    const el = $("import-status");
    el.textContent = msg;
    el.className = "notice mt-12" + (ok ? " ok" : "");
    el.hidden = false;
    formNotice(ok ? msg : "");
  }
  function formNotice(msg) {
    $("form-notice").textContent = msg;
    $("form-notice").hidden = !msg;
  }

  async function importFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return importStatus(file.name + " is larger than 2 MB.", false);
    const text = await file.text();
    const name = file.name.toLowerCase();
    try {
      if (name.endsWith(".json") || /^\s*[[{]/.test(text)) {
        const data = JSON.parse(text);
        if (Array.isArray(data) && data.length && data.every((x) => x && typeof x === "object" && !Array.isArray(x) && pickDocs(x))) {
          startBatch(data.map((x) => ({ request: requestFromCase(caseFromObject(x)), expected: x.expected || null })), file.name);
          importStatus("Loaded " + data.length + " cases from " + file.name + " as a batch.", true);
          return;
        }
        const c = caseFromObject(data);
        state = c;
        edited();
        importStatus("Imported " + c.docs.length + " documents from " + file.name + (c.question ? " with its question." : ". Add the question in the form."), true);
      } else if (name.endsWith(".csv")) {
        const items = importCsv(text);
        state.docs = [];
        addParsed(items, true);
        importStatus("Imported " + items.length + " documents from " + file.name + ". Add the question in the form.", true);
      } else {
        const items = parseText(text);
        if (!items.length) throw new Error("The file is empty.");
        addParsed(items, true);
        importStatus("Imported " + items.length + " documents from " + file.name + ". Add the question in the form.", true);
      }
      renderForm();
      setMode("form");
    } catch (e) {
      importStatus("Could not import " + file.name + ": " + e.message, false);
    }
  }

  function requestFromCase(c) {
    const saved = state;
    state = c;
    const r = buildRequest();
    state = saved;
    return r;
  }

  $("choose-file").addEventListener("click", () => $("file").click());
  $("file").addEventListener("change", (e) => {
    importFile(e.target.files[0]);
    e.target.value = "";
  });
  const dz = $("dropzone");
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("over");
  });
  dz.addEventListener("dragleave", () => dz.classList.remove("over"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("over");
    importFile(e.dataTransfer.files[0]);
  });

  // ---------------------------------------------------------------- scoring (official formula)
  function score(exp, res) {
    if (!exp || !res) return null;
    const ev = (res.evidence || []).map(String);
    const dec = res.decision === exp.decision ? 40 : 0;
    const evPts = Math.max.apply(
      null,
      exp.evidence_sets.map((set) => {
        const m = ev.filter((x) => set.indexOf(x) >= 0).length;
        return Math.min(60, (120 * m) / (ev.length + set.length));
      }),
    );
    return { total: dec + evPts, dec: dec, ev: evPts };
  }

  // ---------------------------------------------------------------- API call
  async function callApi(request) {
    const t0 = performance.now();
    const r = await fetch(API + "?debug=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    if (!r.ok) {
      let msg = "HTTP " + r.status;
      try {
        msg += ": " + ((await r.json()).error || "");
      } catch (_) {}
      throw new Error(msg);
    }
    const response = await r.json();
    return { response, ms: performance.now() - t0 };
  }

  // ---------------------------------------------------------------- single run
  async function run() {
    if (mode === "json" && !applyJson(false)) return;
    const v = validate();
    showErrors(v.errs, v.fields);
    if (v.errs.length) return;
    const request = buildRequest();
    const btn = $("run");
    btn.disabled = true;
    btn.textContent = "Reviewing " + request.documents.length + " documents";
    $("result").innerHTML = '<div class="empty-state">Reading ' + request.documents.length + " documents. This usually takes 2 to 6 seconds.</div>";
    try {
      const { response, ms } = await callApi(request);
      lastRun = { request, response, ms, expected };
      batch = null;
      renderSingle(lastRun);
    } catch (e) {
      $("result").innerHTML = '<div class="errors">The review request failed: ' + esc(e.message) + ". Check your connection and try again.</div>";
    } finally {
      btn.disabled = false;
      btn.textContent = "Run review";
    }
  }

  function renderSingle(runInfo, backToBatch) {
    const { request, response: res, ms } = runInfo;
    const sc = score(runInfo.expected, res);
    const dbg = res.debug || {};
    const decisionText = { eligible: "Eligible", ineligible: "Ineligible", insufficient_info: "Insufficient information" }[res.decision] || res.decision;
    const evIds = (res.evidence || []).map((e) => '<span class="ev-id">' + esc(e) + "</span>").join("");
    $("result").innerHTML =
      (backToBatch ? '<p><button class="btn btn-small" type="button" id="back-batch">Back to batch results</button></p>' : "") +
      '<div class="verdict">' +
      '<div><div class="ev-label">Decision</div><span class="decision ' + esc(res.decision) + '">' + esc(decisionText) + "</span></div>" +
      '<div><div class="ev-label">Evidence (' + (res.evidence || []).length + " of max " + MAX_EVIDENCE + ")</div><div class=\"ev-ids\">" + (evIds || '<span class="hint">none</span>') + "</div></div>" +
      (sc
        ? '<div class="score"><div class="num">' + Math.round(sc.total) + '<span class="hint">/100</span></div><div class="sub">Decision ' + sc.dec + ", evidence " + Math.round(sc.ev) + "<br>against the example's answer key</div></div>"
        : "<div></div>") +
      "</div>" +
      '<p class="explain">' + esc(res.explanation || "") + "</p>" +
      '<div class="meta-line"><span>' + (ms / 1000).toFixed(1) + " s</span>" + (res.case_id != null ? "<span>Case " + esc(res.case_id) + "</span>" : "") + (dbg.model ? "<span>Model " + esc(dbg.model) + "</span>" : "") + (dbg.rule ? "<span>Rule applied: " + esc(dbg.rule) + "</span>" : "") + "</div>" +
      '<div class="result-actions">' +
      '<button class="btn btn-small" type="button" id="copy-json">Copy API response</button>' +
      '<button class="btn btn-small" type="button" id="dl-json">Download as JSON</button>' +
      "</div>" +
      "<details class=\"mt-14\"><summary>API response</summary><pre>" + esc(JSON.stringify(publicPart(res), null, 2)) + "</pre></details>";

    if (backToBatch) $("back-batch").addEventListener("click", renderBatch);
    $("copy-json").addEventListener("click", async (e) => {
      try {
        await navigator.clipboard.writeText(JSON.stringify(publicPart(res), null, 2));
        e.target.textContent = "Copied";
      } catch (_) {
        e.target.textContent = "Copy failed";
      }
      setTimeout(() => (e.target.textContent = "Copy API response"), 1600);
    });
    $("dl-json").addEventListener("click", () => download((res.case_id || "case") + "-result.json", JSON.stringify({ request, response: publicPart(res) }, null, 2), "application/json"));

    // criteria
    const crit = (dbg.analysis && dbg.analysis.criteria) || [];
    $("criteria-panel").hidden = false;
    $("criteria").innerHTML = crit.length
      ? "<table><thead><tr><th>Criterion</th><th>Policy</th><th>Status</th><th>Value</th><th>Proof</th></tr></thead><tbody>" +
        crit
          .map(
            (c) =>
              "<tr><td>" + esc(c.criterion) + (c.reason ? '<div class="reason">' + esc(c.reason) + "</div>" : "") + '</td><td class="mono">' + esc(c.policy_id || "") +
              '</td><td><span class="status ' + esc(c.status) + '">' + esc(c.status) + "</span></td><td>" + esc(c.value == null ? "" : c.value) +
              '</td><td class="mono">' + esc(Array.from(new Set((c.proof_ids || []).concat(c.conflict_ids || []))).join(", ")) + "</td></tr>",
          )
          .join("") +
        "</tbody></table>"
      : '<div class="panel-body empty-state">' + (dbg.error ? "The model could not be reached (" + esc(dbg.error) + "), so the safe fallback answer was returned." : "No criteria were extracted for this case.") + "</div>";

    // documents
    const cited = new Set((res.evidence || []).map(String));
    const ignored = new Map(((dbg.analysis && dbg.analysis.ignored) || []).map((x) => [String(x.id), x.why]));
    $("docs-panel").hidden = false;
    $("doc-view").innerHTML = request.documents
      .map((d) => {
        const id = String(d.id);
        const cls = cited.has(id) ? "cited" : ignored.has(id) ? "ignored" : "";
        return (
          '<div class="doc-card ' + cls + '"><span class="id">' + esc(id) + "</span>" + esc(d.text) +
          (cited.has(id) ? '<span class="tag">cited</span>' : "") +
          (ignored.has(id) ? '<span class="why">Ignored: ' + esc(ignored.get(id)) + "</span>" : "") +
          "</div>"
        );
      })
      .join("");
  }

  function publicPart(res) {
    return { case_id: res.case_id, decision: res.decision, evidence: res.evidence, explanation: res.explanation };
  }

  function download(name, content, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([content], { type: type }));
    a.download = name.replace(/[^\w.-]+/g, "_");
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 0);
  }

  // ---------------------------------------------------------------- batch
  function startBatch(items, label) {
    batch = { items: items.map((x) => ({ request: x.request, expected: x.expected, response: null, ms: 0, error: null })), done: 0, running: true, label: label };
    $("criteria-panel").hidden = true;
    $("docs-panel").hidden = true;
    renderBatch();
    runBatch(batch);
  }

  async function runBatch(b) {
    const queue = b.items.slice();
    const worker = async () => {
      while (queue.length && batch === b) {
        const it = queue.shift();
        try {
          const { response, ms } = await callApi(it.request);
          it.response = response;
          it.ms = ms;
        } catch (e) {
          it.error = e.message;
        }
        b.done++;
        if (batch === b) renderBatch();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    b.running = false;
    if (batch === b) renderBatch();
  }

  function renderBatch() {
    const b = batch;
    if (!b) return;
    const scored = b.items.filter((it) => it.response && it.expected);
    const avg = scored.length ? scored.reduce((s, it) => s + score(it.expected, it.response).total, 0) / scored.length : null;
    const pct = Math.round((100 * b.done) / b.items.length);
    $("criteria-panel").hidden = true;
    $("docs-panel").hidden = true;
    $("result").innerHTML =
      '<div class="batch-bar"><strong>' + esc(b.label) + "</strong><span>" + b.done + " of " + b.items.length + " done</span>" +
      '<div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div id="pbar"></div></div>' +
      (avg != null ? "<span>Average score <strong>" + avg.toFixed(1) + "</strong> over " + scored.length + " scored cases</span>" : "") +
      "</div>" +
      '<div class="table-wrap"><table class="batch-table"><thead><tr><th>Case</th><th>Result</th><th>Expected</th><th class="num">Score</th><th class="num">Time</th></tr></thead><tbody>' +
      b.items
        .map((it, i) => {
          const r = it.response;
          const sc = r && it.expected ? score(it.expected, r) : null;
          const cls = sc ? (sc.total >= 99.5 ? "pass" : sc.dec ? "part" : "fail") : "";
          return (
            '<tr class="' + (r ? "clickable" : "") + '" data-row="' + i + '"' + (r ? ' tabindex="0"' : "") + ">" +
            '<td class="mono nowrap">' + esc(it.request.case_id || "Case " + (i + 1)) + "</td>" +
            "<td>" + (r ? '<span class="status ' + (r.decision === "eligible" ? "met" : r.decision === "ineligible" ? "failed" : "missing") + '">' + esc(r.decision) + '</span> <span class="mono nowrap">' + esc((r.evidence || []).join(", ")) + "</span>" : it.error ? '<span class="fail">' + esc(it.error) + "</span>" : '<span class="hint">waiting</span>') + "</td>" +
            "<td>" + (it.expected ? '<span class="hint">' + esc(it.expected.decision) + '</span> <span class="mono nowrap">' + esc(it.expected.evidence_sets[0].join(", ")) + "</span>" : '<span class="hint">no key</span>') + "</td>" +
            '<td class="num ' + cls + '">' + (sc ? Math.round(sc.total) : "") + "</td>" +
            '<td class="num">' + (r ? (it.ms / 1000).toFixed(1) + " s" : "") + "</td></tr>"
          );
        })
        .join("") +
      "</tbody></table></div>" +
      '<div class="result-actions">' +
      '<button class="btn btn-small" type="button" id="batch-json"' + (b.running ? " disabled" : "") + ">Download results (JSON)</button>" +
      '<button class="btn btn-small" type="button" id="batch-csv"' + (b.running ? " disabled" : "") + ">Download results (CSV)</button>" +
      '<span class="hint">Select a finished row to see its criteria and documents.</span></div>';
    $("pbar").style.width = pct + "%";

    $("result").querySelectorAll("tr.clickable").forEach((tr) => {
      const open = () => {
        const it = b.items[Number(tr.dataset.row)];
        renderSingle({ request: it.request, response: it.response, ms: it.ms, expected: it.expected }, true);
      };
      tr.addEventListener("click", open);
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter") open();
      });
    });
    $("batch-json").addEventListener("click", () =>
      download("batch-results.json", JSON.stringify(b.items.map((it) => ({ request: it.request, response: it.response && publicPart(it.response), error: it.error })), null, 2), "application/json"),
    );
    $("batch-csv").addEventListener("click", () => {
      const q = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
      const lines = [["case_id", "decision", "evidence", "expected_decision", "score", "seconds"].join(",")];
      for (const it of b.items) {
        const r = it.response;
        const sc = r && it.expected ? Math.round(score(it.expected, r).total) : "";
        lines.push([q(it.request.case_id), q(r ? r.decision : "error: " + it.error), q(r ? r.evidence.join(" ") : ""), q(it.expected ? it.expected.decision : ""), sc, r ? (it.ms / 1000).toFixed(1) : ""].join(","));
      }
      download("batch-results.csv", lines.join("\n"), "text/csv");
    });
  }

  // ---------------------------------------------------------------- examples
  async function loadExamples() {
    try {
      const r = await fetch("/api/samples");
      examples = await r.json();
      const sel = $("example");
      for (const ex of examples) {
        const o = document.createElement("option");
        o.value = ex.case_id;
        o.textContent = ex.case_id + ": " + ex.note;
        sel.appendChild(o);
      }
    } catch (_) {
      $("example").disabled = true;
    }
  }
  $("example").addEventListener("change", (e) => {
    const ex = examples.find((x) => x.case_id === e.target.value);
    if (!ex) return;
    state = caseFromObject(ex);
    expected = ex.expected;
    formNotice("Loaded example " + ex.case_id + ". Its answer key is used to score the result until you edit the case.");
    save();
    renderForm();
    if (mode === "json") syncJsonFromState();
    showErrors([]);
    e.target.value = "";
  });
  $("load-all-examples").addEventListener("click", () => {
    if (!examples.length) return importStatus("The example cases could not be loaded.", false);
    startBatch(
      examples.map((ex) => ({ request: requestFromCase(caseFromObject(ex)), expected: ex.expected })),
      "All " + examples.length + " example cases",
    );
  });

  // ---------------------------------------------------------------- run, clear, shortcuts
  $("run").addEventListener("click", run);
  $("clear").addEventListener("click", () => {
    if ((state.docs.length || state.question) && !confirm("Clear the question and all documents in this case?")) return;
    state = { caseId: "", question: "", docs: [] };
    expected = null;
    formNotice("");
    save();
    renderForm();
    if (mode === "json") syncJsonFromState();
    showErrors([]);
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      run();
    }
  });

  // ---------------------------------------------------------------- boot
  restore();
  renderForm();
  loadExamples();
})();
