// Render a force-directed graph of documents and tags using d3.js.
// Documents are small circles; tags are larger nodes. Curved links show:
// - Document -> Tag (documents tagged with that tag): dashed
// - Document -> Document (based on wikilinks): with an arrow to the linked note
// - Document -> Record: purple nodes for links to records in the local research
//   database (http://localhost:8081/?record=<uuid>); hovering shows the person's
//   name, and under it their gender and the years they were seen

import { splitFrontMatter } from "/js/wysiwyg.js";
import { drawGraph3D } from "/js/graph3d.js";

// Global variable to store folder color settings (set by main app)
export let graphFolderColors = [
  {folder: "annotations", color: "#52c41a"},
  {folder: "thesis", color: "#e94b3c"},
  {folder: "thoughts", color: "#ffc107"}
];

export function buildGraphData(linkIndex) {
  const nodes = [];
  const links = [];
  const nodeMap = new Map(); // id -> node for quick lookup

  if (!linkIndex || !linkIndex.notes) return { nodes, links };

  // Helper to normalize note references
  function normKey(s) {
    return String(s).split(/[\\/]/).pop().replace(/\.md$/i, "").toLowerCase().trim();
  }

  const vaultRoot = String(linkIndex.vaultPath || "").replace(/\\/g, "/").replace(/\/+$/, "");

  // Create document nodes from notes index
  for (const [key, path] of Object.entries(linkIndex.notes)) {
    const filePath = String(path);
    const label = filePath.split(/[\\/]/).pop().replace(/\.md$/i, "");

    // Extract folder name from path
    const parts = filePath.split(/[\\/]/);
    const folder = parts.length >= 2 ? parts[parts.length - 2] : "";

    // Notes at the top level of the vault aren't part of the graph.
    if (parts.slice(0, -1).join("/") === vaultRoot) {
      continue;
    }

    // graphFolderColors still drives per-folder coloring when configured;
    // folders without an explicit entry fall back to a default color.
    const folderMatch = graphFolderColors.find(config => config.folder === folder);

    const node = {
      id: key,
      label: label || key,
      type: "document",
      folder: folder,
      color: folderMatch ? folderMatch.color : "#999",
    };
    nodes.push(node);
    nodeMap.set(key, node);
  }

  // Create tag nodes from tag_index — only for tags with at least one file
  // already included as a document node, so tags used solely at the top level
  // of the vault don't show up as disconnected nodes.
  if (linkIndex.tag_index) {
    for (const [tag, tagData] of Object.entries(linkIndex.tag_index)) {
      const docKeys = (tagData.files || [])
        .map(normKey)
        .filter((docKey) => nodeMap.has(docKey));
      if (docKeys.length === 0) continue;

      const node = {
        id: `tag:${tag}`,
        label: `#${tagData.name || tag}`,
        type: "tag",
      };
      nodes.push(node);
      nodeMap.set(node.id, node);

      for (const docKey of docKeys) {
        links.push({
          source: docKey,
          target: node.id,
          type: "tag-link",
          strength: 0.5,
        });
      }
    }
  }

  // Create document-to-document links from backlinks
  if (linkIndex.backlinks) {
    const linkSet = new Set();
    for (const [target, sources] of Object.entries(linkIndex.backlinks)) {
      const tgt = normKey(target);
      if (!nodeMap.has(tgt)) continue;
      for (const source of sources) {
        const src = normKey(source);
        if (!nodeMap.has(src) || src === tgt) continue;
        // Avoid duplicate links (directional)
        const linkId = `${src}->${tgt}`;
        if (linkSet.has(linkId)) continue;
        linkSet.add(linkId);
        links.push({
          source: src,
          target: tgt,
          type: "document-link",
          strength: 1.0,
        });
      }
    }
  }

  // Create record nodes for the record links in the notes shown
  if (linkIndex.records) {
    for (const [url, sources] of Object.entries(linkIndex.records)) {
      const docKeys = [...new Set(sources.map(normKey))].filter((docKey) => nodeMap.has(docKey));
      if (docKeys.length === 0) continue;
      const uuid = (url.match(/record=([0-9a-f-]+)/i) || [])[1] || url;
      const node = {
        id: `record:${url}`,
        label: `Record ${uuid.slice(0, 8)}…`,
        type: "record",
        url,
        color: RECORD_COLOR,
      };
      nodes.push(node);
      nodeMap.set(node.id, node);
      for (const docKey of docKeys) {
        links.push({ source: docKey, target: node.id, type: "record-link", strength: 0.7 });
      }
    }
  }

  // The more links a node has, the larger it is, so the hubs stand out.
  const degree = new Map();
  for (const { source, target } of links) {
    degree.set(source, (degree.get(source) || 0) + 1);
    degree.set(target, (degree.get(target) || 0) + 1);
  }
  for (const node of nodes) {
    node.degree = degree.get(node.id) || 0;
    const { base, growth, max } = NODE_SIZE[node.type];
    node.radius = Math.min(max, base + growth * Math.sqrt(node.degree));
  }

  return { nodes, links };
}

// A node's radius: `base` plus `growth` times the square root of its number of
// links, up to `max`.
const NODE_SIZE = {
  document: { base: 5, growth: 1.5, max: 16 },
  tag: { base: 8, growth: 1.5, max: 22 },
  record: { base: 7, growth: 1.5, max: 16 },
};


// The label of a record node, in two lines: the name ("Cornelis Winckel, van")
// and the details ("♂ 1654–1667").
export function recordLabel({ firstname = "", lastname = "", gender = "", firstseen = "", lastseen = "" }) {
  const g = String(gender).trim().toLowerCase();
  const symbol = /^(m|male|man)$/.test(g) ? "♂" : /^(f|v|female|vrouw|woman)$/.test(g) ? "♀" : "";
  const seen = firstseen || lastseen ? `${firstseen}–${lastseen}` : "";
  return {
    name: [firstname, lastname].filter(Boolean).join(" ") || "(no name)",
    details: [symbol, seen].filter(Boolean).join(" "),
  };
}

// A node's label: its name, and for a record a second, smaller line of details.
function setLabelText(textEl, d) {
  const text = window.d3.select(textEl);
  text.text(null);
  text.append("tspan").text(d.label);
  if (d.details) {
    text
      .append("tspan")
      .attr("class", "graph-label-details")
      .attr("x", d.x ?? 0)
      .attr("dy", "1.3em")
      .attr("font-size", "9px")
      .text(d.details);
  }
}

// The nodes within `steps` steps of `centerId`, following links in both
// directions, and the links between them. Copies, as the simulation changes
// its nodes and links.
export function graphNeighbourhood(nodes, links, centerId, steps) {
  const neighbours = new Map(nodes.map((n) => [n.id, []]));
  for (const { source, target } of links) {
    neighbours.get(source).push(target);
    neighbours.get(target).push(source);
  }
  const reached = new Set([centerId]);
  let frontier = [centerId];
  for (let step = 0; step < steps && frontier.length > 0; step++) {
    const next = [];
    for (const id of frontier) {
      for (const other of neighbours.get(id)) {
        if (!reached.has(other)) {
          reached.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return {
    nodes: nodes.filter((n) => reached.has(n.id)).map((n) => ({ ...n })),
    links: links.filter((l) => reached.has(l.source) && reached.has(l.target)).map((l) => ({ ...l })),
  };
}

export const RECORD_COLOR = "#8e44ad";
export const DOCUMENT_LINK_COLOR = "#e94b3c";
export const TAG_COLOR = "#4a90e2";
export const TAG_LINK_COLOR = "#999";
export const CURRENT_NOTE_COLOR = "#00a3cc";
export const CENTRE_RADIUS = 18;

export function nodeColour(d) {
  return d.type === "tag" ? TAG_COLOR : d.color || "#999";
}

export function linkColour(d) {
  return d.type === "tag-link" ? TAG_LINK_COLOR : d.type === "record-link" ? RECORD_COLOR : DOCUMENT_LINK_COLOR;
}

const NODE_OPACITY = 0.8;
const FADED_NODE_OPACITY = 0.15;
const LINK_OPACITY = 0.5;
const HOVERED_LINK_OPACITY = 0.9;
const FADED_LINK_OPACITY = 0.06;
const LINK_CURVE = 0.15; // how far a link bends, relative to its length
const ARROW_LENGTH = 8;
const ARROW_HALF_WIDTH = 3.5;

// The curve of a link, from the edge of one circle to the edge of the other;
// a link with an arrow stops short of the edge, for the arrow to fit. Null when
// the circles are too close for it (e.g. a node dragged onto another).
function linkCurve({ source, target, type }) {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const gap = type === "document-link" ? ARROW_LENGTH : 0;
  if (Math.hypot(dx, dy) <= source.radius + target.radius + gap) return null;
  // Bending to the same side of the direction keeps the two links of notes
  // that link to each other apart.
  const cx = (source.x + target.x) / 2 - dy * LINK_CURVE;
  const cy = (source.y + target.y) / 2 + dx * LINK_CURVE;
  // A curve leaves its end points in the direction of the control point.
  const towardsControl = (node, distance) => {
    const length = Math.hypot(cx - node.x, cy - node.y);
    return [node.x + ((cx - node.x) / length) * distance, node.y + ((cy - node.y) / length) * distance];
  };
  return {
    start: towardsControl(source, source.radius),
    control: [cx, cy],
    end: towardsControl(target, target.radius + gap),
    tip: towardsControl(target, target.radius),
  };
}

function linkPath(link) {
  const curve = linkCurve(link);
  if (!curve) return "";
  const { start, control, end } = curve;
  return `M${start}Q${control} ${end}`;
}

// The arrow at the end of a link: its point at the circle's edge, in line with
// the end of the curve. A shape of its own, as WebKit doesn't reliably show SVG
// markers on a graph that is drawn again.
function linkArrowPath(link) {
  const curve = linkCurve(link);
  if (!curve) return "";
  const { end, tip } = curve;
  const sideX = (-(tip[1] - end[1]) / ARROW_LENGTH) * ARROW_HALF_WIDTH;
  const sideY = ((tip[0] - end[0]) / ARROW_LENGTH) * ARROW_HALF_WIDTH;
  return `M${tip}L${end[0] + sideX},${end[1] + sideY}L${end[0] - sideX},${end[1] - sideY}Z`;
}

const PREVIEW_SENTENCES = 5;
const PREVIEW_MAX_CHARS = 700; // for notes without clear sentences

// The first sentences of a note's Markdown, as plain text. Parts that aren't
// running text (front matter, headings, code, tables, footnote definitions,
// comments) are skipped.
export function previewSentences(markdown, count = PREVIEW_SENTENCES) {
  const text = splitFrontMatter(String(markdown).replace(/\r\n?/g, "\n"))
    .body.replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^ {0,3}(```|~~~)[\s\S]*?^ {0,3}\1.*$/gm, "");
  const blocks = text.split(/\n[ \t]*\n/).flatMap((block) => {
    const lines = block
      .split("\n")
      .filter((l) => !/^ {0,3}(#{1,6}\s|\||\[\^[^\]]+\]:|([-*_][ \t]*){3,}$)/.test(l));
    // List items and quotes are separate pieces of text; other lines wrap.
    const pieces = [];
    for (const line of lines) {
      if (/^\s*([-*+]|\d+[.)])\s/.test(line) || !pieces.length) pieces.push(line);
      else pieces[pieces.length - 1] += ` ${line}`;
    }
    return pieces;
  });
  const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
  const sentences = [];
  for (const block of blocks) {
    const plain = block
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
      .replace(/\^\[[^\]]*\]|\[\^[^\]]*\]|\[[^\]]*@[^\]]*\]/g, "") // footnotes, citations
      .replace(/\[\[([^\]|]+)\|([^\]]*)\]\]/g, "$2") // [[note|alias]]
      .replace(/\[\[([^\]]+)\]\]/g, "$1") // [[note]]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](url)
      .replace(/<[^>]+>/g, "")
      .replace(/(^|\s)#[\p{L}\p{N}_/-]+/gu, "$1") // #tags
      .replace(/^\s*([-*+]|\d+[.)]|>+)\s+/, "")
      .replace(/(\*\*|__|==|~~|[*`])/g, "")
      .replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, "$1$2") // _italic_
      .replace(/\s+/g, " ")
      .replace(/ ([.,;:!?])/g, "$1") // left by what was taken out
      .trim();
    if (!plain) continue;
    for (const { segment } of segmenter.segment(plain)) {
      sentences.push(segment.trim());
      if (sentences.length === count) break;
    }
    if (sentences.length === count) break;
  }
  const preview = sentences.join(" ");
  return preview.length > PREVIEW_MAX_CHARS ? `${preview.slice(0, PREVIEW_MAX_CHARS).trimEnd()}…` : preview;
}

// The chosen view: kept when the graph is redrawn on returning to its tab, and
// (the mode and what is hidden) across restarts.
const GRAPH_VIEW_KEY = "humd.graphView";
const graphView = loadGraphView();

function loadGraphView() {
  const view = { centre: "", steps: 2, mode: "2d", hidden: [], hideOrphans: false, rotate: false, legendOpen: false };
  try {
    const saved = JSON.parse(localStorage.getItem(GRAPH_VIEW_KEY) || "{}");
    if (saved.mode === "3d") view.mode = "3d";
    if (Array.isArray(saved.hidden)) view.hidden = saved.hidden.filter((h) => typeof h === "string");
    view.hideOrphans = saved.hideOrphans === true;
    view.rotate = saved.rotate === true;
  } catch {
    // A damaged setting: the defaults.
  }
  return view;
}

function saveGraphView() {
  const { mode, hidden, hideOrphans, rotate } = graphView;
  try {
    localStorage.setItem(GRAPH_VIEW_KEY, JSON.stringify({ mode, hidden, hideOrphans, rotate }));
  } catch {
    // Not kept: no harm.
  }
}

// The key under which the legend hides a node: its folder for a note, its type
// otherwise.
export function filterKey(node) {
  return node.type === "document" ? `folder:${node.folder}` : `type:${node.type}`;
}

// The nodes that aren't hidden, and the links between them; without the nodes
// left unlinked, when `hideOrphans`. Node `keep` (the centred one) stays.
export function filterGraph(nodes, links, hidden, hideOrphans, keep) {
  const hiddenKeys = new Set(hidden);
  let shown = new Set(nodes.filter((n) => n.id === keep || !hiddenKeys.has(filterKey(n))).map((n) => n.id));
  const shownLinks = links.filter((l) => shown.has(l.source) && shown.has(l.target));
  if (hideOrphans) {
    const linked = new Set(shownLinks.flatMap((l) => [l.source, l.target]));
    shown = new Set([...shown].filter((id) => id === keep || linked.has(id)));
  }
  return { nodes: nodes.filter((n) => shown.has(n.id)), links: shownLinks };
}

// The nodes whose label contains `query` (ignoring case): exact matches first,
// then those starting with it, then the rest.
export function searchNodes(nodes, query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rank = (label) => (label === q || label === `#${q}` ? 0 : label.startsWith(q) || label.startsWith(`#${q}`) ? 1 : 2);
  return nodes
    .map((node) => ({ node, label: String(node.label).toLowerCase() }))
    .filter(({ label }) => label.includes(q))
    .sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label))
    .map(({ node }) => node);
}

// loadNoteText(id) gives a promise for a note's Markdown, for its preview.
// `records`: {load(urls) -> promise of {url: summary or {error}}, open(url)}, for
// the record nodes; a record is loaded when its node is hovered.
// `options.currentNoteId`: the note last open in the editor, which is marked.
export function renderGraph(container, linkIndex, onDocumentClick, loadNoteText, records, options = {}) {
  if (!window.d3) {
    console.error("d3.js not loaded");
    return;
  }

  const { nodes, links } = buildGraphData(linkIndex);

  if (nodes.length === 0) {
    const msg = document.createElement("div");
    msg.style.padding = "20px";
    msg.style.textAlign = "center";
    msg.style.color = "#999";
    msg.textContent = "No notes to visualize";
    container.appendChild(msg);
    return;
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const currentNoteId = nodeById.get(options.currentNoteId)?.type === "document" ? options.currentNoteId : "";

  const controls = document.createElement("div");
  controls.className = "graph-controls";
  const button = (text, title) => {
    const btn = document.createElement("button");
    btn.className = "graph-button";
    btn.textContent = text;
    if (title) btn.title = title;
    controls.appendChild(btn);
    return btn;
  };

  // What to centre on: a tag, or the current note.
  const tagNodes = nodes
    .filter((n) => n.type === "tag")
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  const centreable = (id) => id === currentNoteId || nodeById.get(id)?.type === "tag";
  if (!centreable(graphView.centre)) graphView.centre = "";

  const centreSelect = document.createElement("select");
  centreSelect.className = "graph-button graph-tag-select";
  centreSelect.title = "Centre the graph on a tag or the current note";
  centreSelect.setAttribute("aria-label", "Centre");
  centreSelect.add(new Option("All notes", ""));
  if (currentNoteId) centreSelect.add(new Option(`Current note: ${nodeById.get(currentNoteId).label}`, currentNoteId));
  for (const tag of tagNodes) centreSelect.add(new Option(`${tag.label} (${tag.degree})`, tag.id));
  centreSelect.value = graphView.centre;
  controls.appendChild(centreSelect);

  // The number of steps from the centre: 1 is what it is linked to, 2 also what
  // those are linked to, and so on.
  const stepsLabel = document.createElement("label");
  stepsLabel.className = "graph-steps";
  stepsLabel.textContent = "Steps";
  stepsLabel.title =
    "How far to go from the centre: 1 shows what it is linked to (a tag's notes), 2 also their other tags and linked notes, and so on";
  const stepsInput = document.createElement("input");
  stepsInput.className = "graph-button graph-steps-input";
  stepsInput.type = "number";
  stepsInput.min = "1";
  stepsInput.step = "1";
  stepsInput.value = String(graphView.steps);
  stepsLabel.appendChild(stepsInput);
  controls.appendChild(stepsLabel);

  // Find a node by its name.
  const searchInput = document.createElement("input");
  searchInput.className = "graph-button graph-search";
  searchInput.type = "search";
  searchInput.placeholder = "Find…";
  searchInput.title = "Find a note, tag or person in the graph (Enter: next match, Esc: clear)";
  searchInput.setAttribute("aria-label", "Find in graph");
  const searchList = document.createElement("datalist");
  searchList.id = `graph-search-list-${Math.random().toString(36).slice(2)}`;
  searchInput.setAttribute("list", searchList.id);
  controls.append(searchInput, searchList);

  const modeBtn = button("", "Show the graph flat (2D) or in space (3D)");
  const rotateBtn = button("Rotate", "Turn the 3D graph slowly");
  const zoomInBtn = button("Zoom In");
  const zoomOutBtn = button("Zoom Out");
  const fitBtn = button("Fit");

  container.appendChild(controls);

  // A record's details are fetched only when its node is hovered, as the record
  // server can be slow: once found they are kept on the node (for redraws too);
  // a failure isn't, so the next hover tries again.
  const pendingRecords = new Map(); // url -> promise
  const loadRecord = (d) => {
    const node = nodeById.get(d.id);
    if (node.loaded || !records?.load) return null;
    if (!pendingRecords.has(node.url)) {
      const request = records
        .load([node.url])
        .then((found) => {
          const summary = found[node.url];
          if (summary && !summary.error) {
            const { name, details } = recordLabel(summary);
            Object.assign(node, { label: name, details, loaded: true });
            updateSearchList();
            return { label: name, details, loaded: true };
          }
          return { details: summary?.error || "not available" };
        })
        .catch((err) => {
          console.warn("Could not load the record:", err);
          return { details: "not available" };
        })
        .finally(() => pendingRecords.delete(node.url));
      pendingRecords.set(node.url, request);
    }
    return pendingRecords.get(node.url);
  };

  let drawing = null; // the drawn graph: {nodes, stop, focus, clearFocus, zoomBy, fit, setRotate}
  let search = { query: "", index: -1 };

  const updateSearchList = () => {
    const labels = [...new Set((drawing?.nodes || []).map((n) => n.label))].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" }),
    );
    searchList.replaceChildren(...labels.map((label) => new Option(label)));
  };

  const updateButtons = () => {
    modeBtn.textContent = graphView.mode === "3d" ? "2D" : "3D";
    rotateBtn.style.display = graphView.mode === "3d" ? "" : "none";
    rotateBtn.classList.toggle("active", graphView.rotate);
  };

  const draw = () => {
    drawing?.stop();
    search = { query: "", index: -1 };
    searchInput.classList.remove("not-found");
    const filtered = filterGraph(nodes, links, graphView.hidden, graphView.hideOrphans, graphView.centre);
    const shown = graphView.centre
      ? graphNeighbourhood(filtered.nodes, filtered.links, graphView.centre, graphView.steps)
      : { nodes: filtered.nodes.map((n) => ({ ...n })), links: filtered.links.map((l) => ({ ...l })) };
    const drawWith = graphView.mode === "3d" ? drawGraph3D : drawGraph;
    drawing = drawWith(container, shown, {
      centerId: graphView.centre,
      currentNoteId,
      onDocumentClick,
      loadNoteText,
      records,
      loadRecord,
      rotate: graphView.rotate,
    });
    updateButtons();
    updateSearchList();
    if (searchInput.value.trim()) findNext();
  };

  // Highlight the next node matching the search, and bring it into view.
  const findNext = () => {
    const query = searchInput.value;
    const matches = searchNodes(drawing.nodes, query);
    searchInput.classList.toggle("not-found", query.trim() !== "" && matches.length === 0);
    if (matches.length === 0) {
      search = { query: "", index: -1 };
      drawing.clearFocus();
      return;
    }
    const index = query === search.query ? (search.index + 1) % matches.length : 0;
    search = { query, index };
    drawing.focus(matches[index].id);
  };

  centreSelect.addEventListener("change", () => {
    graphView.centre = centreSelect.value;
    draw();
  });
  stepsInput.addEventListener("input", () => {
    const steps = parseInt(stepsInput.value, 10);
    if (!(steps >= 1) || steps === graphView.steps) return; // e.g. while retyping
    graphView.steps = steps;
    if (graphView.centre) draw();
  });
  // Don't leave something unusable in the box.
  stepsInput.addEventListener("change", () => {
    stepsInput.value = String(graphView.steps);
  });
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      findNext();
    } else if (event.key === "Escape") {
      event.preventDefault();
      searchInput.value = "";
      searchInput.classList.remove("not-found");
      search = { query: "", index: -1 };
      drawing.clearFocus();
    }
  });
  // A choice from the list (or the box cleared with its ×).
  searchInput.addEventListener("input", (event) => {
    if (!searchInput.value) {
      searchInput.classList.remove("not-found");
      search = { query: "", index: -1 };
      drawing.clearFocus();
    } else if (!event.inputType || event.inputType === "insertReplacementText") {
      findNext();
    }
  });
  modeBtn.addEventListener("click", () => {
    graphView.mode = graphView.mode === "3d" ? "2d" : "3d";
    saveGraphView();
    draw();
  });
  rotateBtn.addEventListener("click", () => {
    graphView.rotate = !graphView.rotate;
    saveGraphView();
    drawing.setRotate(graphView.rotate);
    updateButtons();
  });
  zoomInBtn.addEventListener("click", () => drawing.zoomBy(1.3));
  zoomOutBtn.addEventListener("click", () => drawing.zoomBy(1 / 1.3));
  fitBtn.addEventListener("click", () => drawing.fit());

  container.appendChild(createLegend(nodes, currentNoteId, draw));

  draw();

  return () => drawing?.stop();
}

// The legend at the bottom left: the colours of the folders and kinds of
// nodes, which can be hidden, and of the links.
function createLegend(nodes, currentNoteId, onChange) {
  const legend = document.createElement("details");
  legend.className = "graph-legend";
  legend.open = graphView.legendOpen;
  legend.addEventListener("toggle", () => (graphView.legendOpen = legend.open));
  const summary = document.createElement("summary");
  summary.textContent = "Legend";
  legend.appendChild(summary);

  const row = (swatch, text, key) => {
    const el = document.createElement(key ? "label" : "div");
    el.className = "graph-legend-row";
    if (key) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = !graphView.hidden.includes(key);
      box.addEventListener("change", () => {
        graphView.hidden = box.checked ? graphView.hidden.filter((k) => k !== key) : [...graphView.hidden, key];
        saveGraphView();
        onChange();
      });
      el.appendChild(box);
    }
    const name = document.createElement("span");
    name.textContent = text;
    el.append(swatch, name);
    legend.appendChild(el);
  };
  const dot = (colour, ring = false) => {
    const el = document.createElement("span");
    el.className = `graph-legend-dot${ring ? " ring" : ""}`;
    el.style.setProperty("--swatch", colour);
    return el;
  };
  const line = (colour, style) => {
    const el = document.createElement("span");
    el.className = `graph-legend-line ${style}`;
    el.style.setProperty("--swatch", colour);
    return el;
  };
  const count = (n) => ` (${n})`;

  const folders = new Map(); // folder -> {colour, count}
  for (const n of nodes) {
    if (n.type !== "document") continue;
    const folder = folders.get(n.folder) || { colour: n.color, count: 0 };
    folder.count++;
    folders.set(n.folder, folder);
  }
  const byName = (a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: "base" });
  for (const [folder, { colour, count: n }] of [...folders].sort(byName)) {
    row(dot(colour), `${folder}${count(n)}`, `folder:${folder}`);
  }
  const tags = nodes.filter((n) => n.type === "tag").length;
  if (tags) row(dot(TAG_COLOR), `Tags${count(tags)}`, "type:tag");
  const people = nodes.filter((n) => n.type === "record").length;
  if (people) row(dot(RECORD_COLOR), `Persons${count(people)}`, "type:record");

  const orphans = document.createElement("label");
  orphans.className = "graph-legend-row graph-legend-option";
  const orphansBox = document.createElement("input");
  orphansBox.type = "checkbox";
  orphansBox.checked = graphView.hideOrphans;
  orphansBox.addEventListener("change", () => {
    graphView.hideOrphans = orphansBox.checked;
    saveGraphView();
    onChange();
  });
  orphans.append(orphansBox, "Hide unlinked notes");
  legend.appendChild(orphans);

  const separator = document.createElement("div");
  separator.className = "graph-legend-separator";
  legend.appendChild(separator);
  if (currentNoteId) row(dot(CURRENT_NOTE_COLOR, true), "Current note");
  row(line(DOCUMENT_LINK_COLOR, "arrow"), "Link between notes");
  row(line(TAG_LINK_COLOR, "dashed"), "Tagged");
  if (people) row(line(RECORD_COLOR, ""), "Mentions a person");
  const hint = document.createElement("div");
  hint.className = "graph-legend-hint";
  hint.textContent = "Larger: more links. Double-click a note to open it.";
  legend.appendChild(hint);
  return legend;
}

// Draw `nodes` and `links` in a new SVG, in place of the previous one. With
// `centerId`, that node stays in the middle of the view. Returns the drawing:
// {nodes, stop(), focus(id), clearFocus(), zoomBy(factor), fit(), setRotate()}.
function drawGraph(
  container,
  { nodes, links },
  { centerId, currentNoteId, onDocumentClick, loadNoteText, records, loadRecord },
) {
  container.querySelector("svg")?.remove();

  // Get container dimensions
  const width = container.clientWidth || 800;
  const height = container.clientHeight || 600;

  const centerNode = nodes.find((n) => n.id === centerId);
  if (centerNode) {
    centerNode.radius = Math.max(centerNode.radius, CENTRE_RADIUS);
    centerNode.fx = width / 2;
    centerNode.fy = height / 2;
  }
  const currentNode = nodes.find((n) => n.id === currentNoteId);

  // Create SVG
  const svg = window.d3
    .select(container)
    .append("svg")
    .attr("width", width)
    .attr("height", height)
    .style("background", "var(--bg-primary)")
    .style("display", "block");

  // Create a group for zooming
  const g = svg.append("g");

  // Create force simulation
  const simulation = window.d3
    .forceSimulation(nodes)
    .force(
      "link",
      window.d3
        .forceLink(links)
        .id((d) => d.id)
        .strength((d) => d.strength)
        .distance(30),
    )
    .force("charge", window.d3.forceManyBody().strength(-150))
    .force(
      "collide",
      window.d3.forceCollide().radius((d) => d.radius + 6),
    );
  // A centred node holds everything in place, as all nodes are connected to it.
  if (!centerNode) simulation.force("center", window.d3.forceCenter(width / 2, height / 2));

  // Add links
  const linkElements = g
    .append("g")
    .selectAll("path")
    .data(links)
    .enter()
    .append("path")
    .attr("fill", "none")
    .attr("stroke", linkColour)
    .attr("stroke-width", (d) => (d.type === "tag-link" ? 1 : d.type === "record-link" ? 1.5 : 2))
    .attr("stroke-dasharray", (d) => (d.type === "tag-link" ? "4,4" : "none"))
    .attr("opacity", LINK_OPACITY)
    .style("transition", "opacity 0.15s");

  // Add the arrows of the links between documents
  const arrowElements = g
    .append("g")
    .selectAll("path")
    .data(links.filter((d) => d.type === "document-link"))
    .enter()
    .append("path")
    .attr("class", "graph-link-arrow")
    .attr("fill", DOCUMENT_LINK_COLOR)
    .attr("opacity", LINK_OPACITY)
    .style("transition", "opacity 0.15s");

  // A ring around the current note
  const haloElements = g
    .append("g")
    .selectAll("circle")
    .data(currentNode ? [currentNode] : [])
    .enter()
    .append("circle")
    .attr("class", "graph-current-halo")
    .attr("r", (d) => d.radius + 4)
    .attr("fill", "none")
    .attr("stroke", CURRENT_NOTE_COLOR)
    .attr("stroke-width", 2.5)
    .attr("pointer-events", "none")
    .style("transition", "opacity 0.15s");

  // Add nodes
  const nodeElements = g
    .append("g")
    .selectAll("circle")
    .data(nodes)
    .enter()
    .append("circle")
    .attr("r", (d) => d.radius)
    .attr("fill", nodeColour)
    .attr("opacity", NODE_OPACITY)
    .style("transition", "opacity 0.15s")
    .style("cursor", (d) => (d.type === "document" || d.type === "record" ? "pointer" : "default"));

  // The node found with the search, if any.
  let focused = null;

  // Always labelled: the centred node, the current note and the one found.
  // Tags and records show theirs on hover.
  const labelShown = (d) => d === centerNode || d === currentNode || d === focused;

  // Add labels (shown on hover)
  const labels = g
    .append("g")
    .selectAll("text")
    .data(nodes)
    .enter()
    .append("text")
    .attr("class", "graph-label")
    .attr("text-anchor", "middle")
    .attr("dy", (d) => `${d.radius + 12}px`)
    .attr("font-size", "11px")
    .attr("pointer-events", "none")
    .attr("opacity", (d) => (labelShown(d) ? 1 : 0))
    .each(function (d) {
      setLabelText(this, d);
    })
    .style("fill", "var(--text-primary)");

  const preview = createNotePreview(container, loadNoteText);

  // A hovered record: fetch its details (once), showing "loading…" meanwhile.
  const labelOf = (d) => labels.filter((node) => node === d).node();
  const showRecord = (d) => {
    const request = loadRecord?.(d);
    if (!request) return;
    d.details = "loading…";
    setLabelText(labelOf(d), d);
    request.then((info) => {
      Object.assign(d, info);
      setLabelText(labelOf(d), d);
    });
  };

  // Fade everything that isn't connected to the node.
  const fadeAround = (d) => {
    const touches = (link) => link.source === d || link.target === d;
    const connected = new Set([d]);
    for (const link of links) {
      if (touches(link)) connected.add(link.source).add(link.target);
    }
    const nodeOpacity = (node) => (connected.has(node) ? NODE_OPACITY : FADED_NODE_OPACITY);
    nodeElements.attr("opacity", nodeOpacity);
    haloElements.attr("opacity", (node) => (connected.has(node) ? 1 : FADED_NODE_OPACITY));
    const linkOpacity = (link) => (touches(link) ? HOVERED_LINK_OPACITY : FADED_LINK_OPACITY);
    linkElements.attr("opacity", linkOpacity);
    arrowElements.attr("opacity", linkOpacity);
  };
  // Back to the view without hovering: around the node found, if any.
  const rest = () => {
    if (focused) {
      fadeAround(focused);
    } else {
      nodeElements.attr("opacity", NODE_OPACITY);
      haloElements.attr("opacity", 1);
      linkElements.attr("opacity", LINK_OPACITY);
      arrowElements.attr("opacity", LINK_OPACITY);
    }
    labels.attr("opacity", (node) => (labelShown(node) ? 1 : 0));
  };

  // Hover effects: a tag shows its name, a note a preview.
  nodeElements
    .on("mouseenter", (event, d) => {
      fadeAround(d);
      labels.attr("opacity", (node) => ((node === d && d.type !== "document") || labelShown(node) ? 1 : 0));
      if (d.type === "document") preview.show(d, event);
      if (d.type === "record") showRecord(d);
    })
    .on("mousemove", (event) => preview.move(event))
    .on("mouseleave", () => {
      rest();
      preview.hide();
    });

  // Command+click or a double-click opens a document, or a record in the
  // browser (a regular click can start a drag).
  const open = (d) => openNode(d, onDocumentClick, records);
  nodeElements.on("click", (event, d) => {
    if ((event.metaKey || event.ctrlKey) && open(d)) event.preventDefault();
  });
  nodeElements.on("dblclick", (event, d) => {
    if (d.type !== "document" && d.type !== "record") return;
    event.preventDefault();
    event.stopPropagation(); // keep it from the zoom on double-click
    preview.hide();
    open(d);
  });

  // Add drag behavior to nodes
  nodeElements.call(
    window.d3
      .drag()
      .on("start", (event, d) => {
        d.fx = d.x;
        d.fy = d.y;
      })
      .on("drag", (event, d) => {
        // Only now: nodes moving on a mere press would get in the way of a double-click.
        preview.hide();
        simulation.alphaTarget(0.3).restart();
        d.fx = event.x;
        d.fy = event.y;
      })
      .on("end", (event, d) => {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = d === centerNode ? width / 2 : null;
        d.fy = d === centerNode ? height / 2 : null;
      }),
  );

  // Setup zoom behavior
  const zoom = window.d3
    .zoom()
    .scaleExtent([0.5, 5])
    .on("zoom", (event) => {
      g.attr("transform", event.transform);
    });

  svg.call(zoom);

  // Show the point (x, y) of the graph in the middle, at `scale`.
  const centreOn = (x, y, scale) => {
    svg
      .transition()
      .duration(750)
      .call(zoom.transform, window.d3.zoomIdentity.translate(width / 2 - scale * x, height / 2 - scale * y).scale(scale));
  };

  // Function to fit all nodes in view
  const fitToScreen = () => {
    if (centerNode) {
      // Keep the centred node in the middle: scale to the farthest node from it.
      const reach = (axis, size) =>
        (2 * Math.max(...nodes.map((n) => Math.abs(n[axis] - centerNode[axis]) + n.radius))) / size;
      const scale = Math.min(2, 0.85 / Math.max(reach("x", width), reach("y", height)));
      centreOn(centerNode.x, centerNode.y, scale);
      return;
    }
    const bounds = g.node().getBBox();
    const scale = 0.85 / Math.max(bounds.width / width, bounds.height / height);
    centreOn(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, scale);
  };

  // Update positions on simulation tick
  const updatePositions = () => {
    linkElements.attr("d", linkPath);
    arrowElements.attr("d", linkArrowPath);

    nodeElements.attr("cx", (d) => d.x).attr("cy", (d) => d.y);
    haloElements.attr("cx", (d) => d.x).attr("cy", (d) => d.y);

    labels.attr("x", (d) => d.x).attr("y", (d) => d.y);
    labels.select("tspan.graph-label-details").attr("x", (d) => d.x);
  };
  simulation.on("tick", updatePositions);

  let fitTimer = null;
  if (centerNode) {
    // Show the result of a choice settled, so the fit below is the right one.
    simulation.stop();
    simulation.tick(300);
    updatePositions();
    fitToScreen();
  } else {
    // Fit to screen after simulation settles
    fitTimer = setTimeout(fitToScreen, 500);
  }

  return {
    nodes,
    stop() {
      clearTimeout(fitTimer);
      preview.remove();
      simulation.stop();
      svg.remove();
    },
    focus(id) {
      focused = nodes.find((n) => n.id === id) || null;
      rest();
      if (focused) centreOn(focused.x, focused.y, Math.max(window.d3.zoomTransform(svg.node()).k, 1.5));
      return Boolean(focused);
    },
    clearFocus() {
      focused = null;
      rest();
    },
    zoomBy(factor) {
      svg.transition().call(zoom.scaleBy, factor);
    },
    fit: fitToScreen,
    setRotate() {}, // only in 3D
  };
}

// Open a document, or a record in the browser. False for other nodes.
export function openNode(d, onDocumentClick, records) {
  if (d.type === "document" && onDocumentClick) onDocumentClick(d.id);
  else if (d.type === "record" && records?.open) records.open(d.url);
  else return false;
  return true;
}

// The box with a note's name and first sentences, next to the pointer.
export function createNotePreview(container, loadNoteText) {
  const el = document.createElement("div");
  el.className = "graph-note-preview";
  el.style.display = "none";
  const name = document.createElement("div");
  name.className = "graph-note-preview-name";
  const text = document.createElement("div");
  text.className = "graph-note-preview-text";
  el.append(name, text);
  container.appendChild(el);

  let timer = null;
  let shownNode = null;
  let pointer = { x: 0, y: 0 };
  const texts = new Map(); // note id -> preview text, while this graph is shown

  const place = () => {
    if (el.style.display === "none") return;
    const gap = 14;
    const margin = 8;
    const { offsetWidth: w, offsetHeight: h } = el;
    let left = pointer.x + gap;
    let top = pointer.y + gap;
    if (left + w > window.innerWidth - margin) left = pointer.x - gap - w;
    if (top + h > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - margin - h);
    el.style.left = `${Math.max(margin, left)}px`;
    el.style.top = `${top}px`;
  };

  const hide = () => {
    clearTimeout(timer);
    shownNode = null;
    el.style.display = "none";
  };

  return {
    show(node, event) {
      hide();
      pointer = { x: event.clientX, y: event.clientY };
      shownNode = node;
      // A short wait, so moving across the graph doesn't read every note on the way.
      timer = setTimeout(async () => {
        name.textContent = node.label;
        text.textContent = texts.get(node.id) || "";
        el.style.display = "block";
        place();
        if (texts.has(node.id) || !loadNoteText) return;
        let preview = "";
        try {
          preview = previewSentences(await loadNoteText(node.id));
        } catch (err) {
          console.warn("Could not read the note for its preview:", err);
          return;
        }
        texts.set(node.id, preview);
        if (shownNode !== node) return;
        text.textContent = preview;
        place();
      }, 200);
    },
    move(event) {
      pointer = { x: event.clientX, y: event.clientY };
      place();
    },
    hide,
    remove() {
      hide();
      el.remove();
    },
  };
}
