// humd-editor frontend entry point. Pure layers live in sibling modules
// (api, icons, markdown); this file holds the stateful application logic.
import { apiFetch, apiPost } from "/js/api.js";
import { ICON_CHEVRON, ICON_FOLDER_CLOSED, ICON_FOLDER_OPEN, getFileIcon } from "/js/icons.js";
import {
  buildPreviewShell,
  configureMarked,
  renderMarkdownBody,
  rewriteImageSources,
  extractComments,
  restoreComments,
  parseHeadingAttrs,
  parseNumberSectionsOverride,
  COMMENT_BALLOON_SVG,
} from "/js/markdown.js";
import { renderGraph, graphFolderColors } from "/js/graph.js";
import {
  enableWysiwyg,
  disableWysiwyg,
  isWysiwygActive,
  isWysiwygBusy,
  syncWysiwygFromTextarea,
  setWysiwygViewVisible,
  getWysiwygFootnotes,
  setWysiwygFootnoteContent,
  setWysiwygNumberSections,
  getWysiwygRoot,
  getWysiwygHandle,
  flushWysiwygToTextarea,
  splitFrontMatter,
} from "/js/wysiwyg.js";
import { splitBlocks, uniqueFootnoteId, addFootnoteDefinition, findDefinitions } from "/js/source-merge.js";
import { setPreviewStyleUserCss } from "/js/preview-style.js";
import { clipboardToMarkdown } from "/js/paste.js";
import { matchVaultFiles } from "/js/quick-open.js";

// ===== STATE =====

let currentPlatform = "macos";
let currentVaultPath = null;
let currentFilePath = null;
let currentUserCss = "";
let currentSpellCheck = true;
let currentNumberSections = true;
let currentAutoSave = false;
let currentSmartQuotes = false;
let currentBibPath = null;
let currentCslPath = null;
let currentPandocRefDocPath = null;
let currentUserNickname = "";
// The AI models (settings.json "aiModels", each with its "key" and service
// "name" from /api/ai-models), the selected one's key ("aiModel"), and the
// services the Add dialog offers (AI_PRESETS in server.py).
let currentAiModels = [];
let currentAiModel = "";
let aiPresets = [];
let currentDocumentLanguage = "English"; // target language for translation (vault-wide setting)
let currentGraphFolderColors = []; // array of {folder, color} for graph visualization
let vaultIsGitRepo = false; // is the current vault a git working tree?
let gitCommitInFlight = false; // serialise commit triggers (blur + timer)
let gitAuthErrorShown = false; // only nag about credentials once per session
let gitAutoCommitTimer = null; // 60-min periodic commit interval handle
let proofreadRange = null; // { start, end } in the editor that proofreading targets
let suggestionPanelMode = "proofread"; // "proofread" | "translate" | "zotseek" — which feature owns the shared panel
let isDirty = false;
let isInitialized = false;
let activeSidebarTab = "files";
let statsDebounceTimer = null;
// Show documents formatted (Milkdown) rather than as Markdown source; ⌘/
// switches. Remembered across documents and sessions.
let richTextMode = true;
let printIframe = null; // reused hidden iframe the print flow renders into
let autoSaveDebounceTimer = null;
let tabs = [];
let undoStack = [];
let redoStack = [];
let undoDebounceTimer = null;
let activeTabId = null;

// Multi-pane state
let panes = [];
let activePaneId = null;
let paneCounter = 0;

// Auto-saves during tab/pane switches run in the background (awaiting them
// mid-switch opens a reentrancy window — see switchActivePane). Chain writes
// per path so a quick A→B→A bounce can't land an older write after a newer one.
const pendingWrites = new Map(); // path -> tail of that file's write chain
function queueWriteFile(path, content) {
  const prev = pendingWrites.get(path) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => apiPost("/api/write-file", { path, content }));
  pendingWrites.set(path, next);
  return next;
}

// Bumped on every tab switch / preview render; async continuations compare
// their captured value after each await and bail if a newer run superseded them.
let tabSwitchGen = 0;


class Pane {
  constructor(id, containerEl) {
    this.id = id;
    this.containerEl = containerEl;
    this.tabs = [];
    this.activeTabId = null;
    this.currentFilePath = null;
    this.isDirty = false;
    this.undoStack = [];
    this.redoStack = [];
    this.editorEl = containerEl.querySelector(".editor-textarea");
    this.tabBarEl = containerEl.querySelector(".editor-tab-bar");
    this.toolbarEl = containerEl.querySelector(".editor-toolbar");
    this.noteTagsEl = containerEl.querySelector(".note-tags");
    this.commentGutterEl = containerEl.querySelector(".editor-comment-gutter");
    this.graphContainerEl = containerEl.querySelector(".graph-container");
    this.mediaContainerEl = containerEl.querySelector(".media-container");
  }
}
let tabCounter = 0;
let fileTreeCache = [];
let vaultHashCache = ""; // notes' paths + mtimes: changes on every save
let vaultTreeHashCache = ""; // all paths: changes when the file browser's contents change
// The graph tab's stand-in for a path (it is saved with the open tabs).
const GRAPH_TAB_PATH = "__graph__";

let noteIndexCache = {}; // lowercased note name -> full path, from the link index
let tagIndexCache = {}; // lowercased tag -> {name, count, files}, from the link index
let untaggedCache = []; // paths of files with no tags at all, from the link index
let backlinksCache = {}; // wikilink target name -> [source note stems], from the link index
let recordsCache = {}; // record link (http://localhost:8081/?record=…) -> [note stems], from the link index
let graphCleanup = null; // Cleanup function for the current graph simulation

// Editor autocomplete ([[wikilinks]] and #tags)
let acActive = false;
let acType = null; // "wikilink" | "tag"
let acStart = 0; // index in the editor value where the query begins
let acItems = [];
let acIndex = 0;
let acTarget = "source"; // "source" (textarea) | "rich" (formatted view)
let acQueryLen = 0; // formatted view: length of the typed query
let acDismissedAt = null; // formatted view: text before the cursor when Esc closed the list

// Citation engine state
let citeBibData = null;
let citeTemplateName = null;
// Monotonic so each loaded CSL gets a unique template name (citation-js caches
// compiled engines by name and won't recompile under a reused name).
let cslTemplateCounter = 0;

// ===== INLINE RENAME =====

async function startInlineRename(nameEl, oldPath) {
  if (!nameEl.isConnected) return;
  // One rename at a time, and never in the middle of a drag.
  if (document.querySelector(".tree-rename-input")) return;
  if (document.body.classList.contains("dragging-file")) return;

  const oldName = oldPath.split("/").pop();
  const input = document.createElement("input");
  input.type = "text";
  input.className = "tree-rename-input";
  input.value = oldName;
  // Keep clicks inside the field from bubbling to the row (which would open
  // the file) while the user is positioning the caret.
  input.addEventListener("click", (e) => e.stopPropagation());
  nameEl.replaceWith(input);
  input.focus();
  const dotIdx = oldName.lastIndexOf(".");
  input.setSelectionRange(0, dotIdx > 0 ? dotIdx : oldName.length);

  let done = false;

  async function commit() {
    if (done) return;
    done = true;
    let newName = input.value.trim();
    // Typing just "chapter" for "notes.md" keeps the extension (only the
    // name part is selected, but select-all-and-type is easy to do).
    const oldExt = oldName.lastIndexOf(".") > 0 ? oldName.slice(oldName.lastIndexOf(".")) : "";
    const isFolder = !!nameEl.closest(".tree-label");
    if (newName && oldExt && !isFolder && !newName.includes(".")) newName += oldExt;
    if (!newName || newName === oldName) {
      input.replaceWith(nameEl);
      runPendingTreeRefresh();
      return;
    }
    try {
      const result = await apiPost("/api/rename-file", { old_path: oldPath, new_name: newName });
      const newPath = result.path;
      remapTabPaths(oldPath, newPath);
      renderTabBar();
      input.replaceWith(nameEl); // so the refresh below isn't deferred for it
      // A renamed folder (and open folders inside it) should stay open: give
      // their <ul>s the new path before the refresh reads which are open.
      document.querySelectorAll("#file-tree ul[data-path]").forEach((ul) => {
        const p = ul.dataset.path;
        if (p === oldPath || p.startsWith(oldPath + "/")) ul.dataset.path = newPath + p.slice(oldPath.length);
      });
      await refreshFileTree();
      if (currentFilePath === newPath) await revealFileInTree(newPath);
      // The server rewrites [[wikilinks]] to the renamed note across the vault;
      // refresh the index and any open notes that were edited on disk.
      await buildLinkIndex();
      await reloadCleanTabsFromDisk();
      showStatus(`Renamed to "${newName}"`);
      handleGitResult(result.git);
    } catch (err) {
      input.replaceWith(nameEl);
      showStatus(`Rename failed: ${apiErrorMessage(err)}`, true);
      runPendingTreeRefresh();
    }
  }

  function cancel() {
    if (done) return;
    done = true;
    input.replaceWith(nameEl);
    runPendingTreeRefresh();
  }

  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      input.removeEventListener("blur", commit);
      cancel();
    }
  });
}

// Hovering a tree name without moving the cursor for ~1s opens inline rename.
// Any cursor movement restarts the timer, so it only fires when the pointer
// genuinely rests on the name. Only real pointer movement counts: when the
// tree is redrawn under a still pointer, the browser sends the new element a
// "mouseenter" at the same position, which must not start a rename. A click
// or drag ("open"/"move", not "rename") blocks it until the pointer leaves
// the name, and it never fires during a drag or with a button held down.
let lastPointerX = -1;
let lastPointerY = -1;
document.addEventListener(
  "mousemove",
  (e) => {
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
  },
  true,
);

function addHoverRename(nameEl, path) {
  let timer = null;
  let blocked = false;
  let lastX = 0;
  let lastY = 0;
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const schedule = (e) => {
    lastX = e.clientX;
    lastY = e.clientY;
    clear();
    if (blocked || e.buttons || document.body.classList.contains("dragging-file")) return;
    timer = setTimeout(() => {
      timer = null;
      if (blocked || document.body.classList.contains("dragging-file")) return;
      blocked = true; // after this rename, don't start another one here
      startInlineRename(nameEl, path);
    }, 1000);
  };
  nameEl.addEventListener("mouseenter", (e) => {
    // mouseenter comes before the mousemove that records the new position:
    // an unchanged position means the pointer didn't move (a redraw).
    if (e.clientX === lastPointerX && e.clientY === lastPointerY) {
      lastX = e.clientX;
      lastY = e.clientY;
      return;
    }
    schedule(e);
  });
  // Only a real move restarts the timer; ignore the sub-pixel jitter a still
  // hand/trackpad emits, otherwise the 1s timer never elapses.
  nameEl.addEventListener("mousemove", (e) => {
    if (Math.abs(e.clientX - lastX) < 4 && Math.abs(e.clientY - lastY) < 4) return;
    schedule(e);
  });
  nameEl.addEventListener("mouseleave", () => {
    blocked = false;
    clear();
  });
  nameEl.addEventListener("mousedown", () => {
    blocked = true;
    clear();
  });
}

// ===== MULTI-PANE MANAGEMENT =====

function renderPaneTabBar(pane) {
  const bar = pane.tabBarEl;
  bar.innerHTML = "";
  const paneActiveTabId = pane.id === activePaneId ? activeTabId : pane.activeTabId;
  const paneTabs = pane.id === activePaneId ? tabs : pane.tabs;

  paneTabs.forEach((tab) => {
    const el = document.createElement("div");
    el.className = "editor-tab" + (tab.id === paneActiveTabId ? " active" : "");
    el.dataset.tabId = tab.id;

    const nameEl = document.createElement("span");
    nameEl.className = "tab-filename" + (tab.isDirty ? " tab-dirty" : "");
    nameEl.textContent = tab.isGraph ? "Graph" : tab.path.split("/").pop();
    nameEl.title = tab.isGraph ? "Graph visualization" : tab.path;
    el.appendChild(nameEl);

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.title = "Close tab";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      switchActivePane(pane.id);
      closeTab(tab.id);
    });
    el.appendChild(closeBtn);

    el.addEventListener("click", () => {
      switchActivePane(pane.id);
      switchToTab(tab.id);
    });
    bar.appendChild(el);
  });

  bar.querySelector(".editor-tab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
}

function showMediaContainerForPane(pane, tab) {
  const c = pane.mediaContainerEl;
  if (!c) return;
  const url = `/api/image?path=${encodeURIComponent(tab.path)}`;
  c.innerHTML =
    tab.mediaType === "pdf"
      ? `<iframe class="media-frame" src="${url}" title="PDF preview"></iframe>`
      : `<img class="media-image" src="${url}" alt="">`;
  c.style.display = "flex";
}

// macOS spell checking in the Markdown and formatted views: both inherit the
// pane's spellcheck attribute (the formatted view's editor has none of its own).
function applySpellCheck() {
  for (const pane of panes) pane.containerEl.spellcheck = currentSpellCheck;
}

function createPane() {
  const template = document.getElementById("pane-template");
  const clone = template.content.cloneNode(true);
  const container = document.getElementById("editor-pane");

  const paneEl = clone.querySelector(".editor-pane-instance");
  const id = `pane-${paneCounter++}`;
  paneEl.dataset.paneId = id;
  paneEl.spellcheck = currentSpellCheck;

  const searchPanel = document.getElementById("editor-search-panel");
  container.insertBefore(paneEl, searchPanel);

  const pane = new Pane(id, paneEl);
  panes.push(pane);

  setupPaneEventListeners(pane);

  if (panes.length === 1) {
    activePaneId = id;
    pane.editorEl.id = "editor";
    pane.tabBarEl.id = "editor-tab-bar";
    pane.toolbarEl.id = "editor-toolbar";
    pane.noteTagsEl.id = "note-tags";
    pane.commentGutterEl.id = "editor-comment-gutter";
    pane.graphContainerEl.id = "graph-container";
    pane.mediaContainerEl.id = "media-container";
    pane.containerEl.classList.add("active");
  }

  return pane;
}

function setupPaneEventListeners(pane) {
  const editor = pane.editorEl;
  editor.addEventListener("input", onEditorInput);
  editor.addEventListener("keydown", onEditorKeydown);
  editor.addEventListener("keydown", onEditorPasteKeydown);
  editor.addEventListener("paste", onEditorPaste);
  editor.addEventListener("scroll", scheduleCommentGutterRender, { passive: true });
  editor.addEventListener("blur", () => setTimeout(closeAutocomplete, 100));
  editor.addEventListener("blur", onEditorBlurCommit);
  editor.addEventListener("scroll", closeAutocomplete, { passive: true });
  editor.addEventListener("mouseup", closeAutocomplete);
  editor.addEventListener("click", onEditorModifierClick);

  editor.addEventListener("focus", () => {
    switchActivePane(pane.id);
  });
  pane.containerEl.addEventListener("mousedown", () => {
    switchActivePane(pane.id);
  });

  // mousedown + preventDefault (not click) so opening the menu never shifts
  // focus off the textarea — the editor's selection is never touched, rather
  // than relying on blur to preserve it (which isn't consistent everywhere).
  // stopPropagation skips the pane's own mousedown->switchActivePane listener,
  // so that's called explicitly first (matters when clicking "..." in a
  // non-active split pane).
  pane.containerEl.querySelector(".editor-actions-btn").addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    switchActivePane(pane.id);
    const rect = e.currentTarget.getBoundingClientRect();
    showEditorActionsMenu(rect.left, rect.bottom + 4);
  });
  pane.containerEl.querySelector(".export-docx-btn").addEventListener("click", exportToWord);
  pane.containerEl.querySelector(".print-btn").addEventListener("click", printPreview);

  pane.containerEl.querySelector(".wysiwyg-toggle-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    switchActivePane(pane.id);
    toggleWysiwygForPane(pane);
  });

  pane.containerEl
    .querySelector(".tab-scroll-left")
    .addEventListener("click", () => scrollTabBar(-1));
  pane.containerEl
    .querySelector(".tab-scroll-right")
    .addEventListener("click", () => scrollTabBar(1));

  pane.tabBarEl.addEventListener("scroll", updateTabScrollButtons, { passive: true });
}

function saveActivePaneState() {
  const activePane = panes.find((p) => p.id === activePaneId);
  if (activePane) {
    // Flush the live editor text into its tab first. The editor DOM (id="editor")
    // holds edits that haven't been copied back into the tab model yet; without
    // this, saving the pane persists a stale tab.content and the latest edits are
    // lost when the pane is shown again. Mirrors the flush switchToTab does.
    const cur = getActiveTab();
    if (cur && !cur.isGraph && !cur.isMedia) {
      cur.content = getEditorContent();
      cur.isDirty = isDirty;
      cur.undoStack = undoStack.slice();
      cur.redoStack = redoStack.slice();
    }
    activePane.tabs = tabs;
    activePane.activeTabId = activeTabId;
    activePane.currentFilePath = currentFilePath;
    activePane.isDirty = isDirty;
    activePane.undoStack = undoStack;
    activePane.redoStack = redoStack;
  }
}

// Deliberately synchronous: the whole handoff (flush, id swap, global swap)
// must commit before any other event handler can run. An await in here lets a
// second switch interleave — duplicate renders, stolen focus, and keystrokes
// landing in the wrong pane's textarea. Disk writes go through queueWriteFile.
function switchActivePane(paneId) {
  if (activePaneId === paneId) return;

  const prevPane = panes.find((p) => p.id === activePaneId);
  const nextPane = panes.find((p) => p.id === paneId);
  if (!nextPane) return;

  if (prevPane) {
    // The editor DOM is about to be handed to the other pane, so commit the
    // outgoing pane's live edits now. A pending debounce would otherwise fire
    // against the wrong pane's editor, so cancel those timers first.
    clearTimeout(autoSaveDebounceTimer);
    clearTimeout(undoDebounceTimer);
    const outgoingTab = getActiveTab();
    saveActivePaneState(); // flushes the live editor text into outgoingTab
    if (outgoingTab && !outgoingTab.isGraph && !outgoingTab.isMedia && outgoingTab.isDirty) {
      const written = outgoingTab.content;
      queueWriteFile(outgoingTab.path, written)
        .then(() => {
          // Only mark clean if nothing was typed since this write was queued.
          if (outgoingTab.content === written) {
            outgoingTab.isDirty = false;
            if (prevPane.currentFilePath === outgoingTab.path) prevPane.isDirty = false;
            renderPaneTabBar(prevPane); // drop the dirty dot from its tab bar
          }
        })
        .catch((e) => console.error("Auto-save on pane switch failed:", e));
    }

    prevPane.editorEl.id = "";
    prevPane.tabBarEl.id = "";
    prevPane.toolbarEl.id = "";
    prevPane.noteTagsEl.id = "";
    prevPane.commentGutterEl.id = "";
    prevPane.graphContainerEl.id = "";
    prevPane.mediaContainerEl.id = "";

    prevPane.containerEl.classList.remove("active");
  }

  activePaneId = paneId;
  tabs = nextPane.tabs;
  activeTabId = null; // Set to null temporarily to force switchToTab to execute rendering logic
  currentFilePath = nextPane.currentFilePath;
  isDirty = nextPane.isDirty;
  undoStack = nextPane.undoStack;
  redoStack = nextPane.redoStack;

  nextPane.editorEl.id = "editor";
  nextPane.tabBarEl.id = "editor-tab-bar";
  nextPane.toolbarEl.id = "editor-toolbar";
  nextPane.noteTagsEl.id = "note-tags";
  nextPane.commentGutterEl.id = "editor-comment-gutter";
  nextPane.graphContainerEl.id = "graph-container";
  nextPane.mediaContainerEl.id = "media-container";

  nextPane.containerEl.classList.add("active");

  const searchPanel = document.getElementById("editor-search-panel");
  if (searchPanel) {
    nextPane.containerEl.appendChild(searchPanel);
  }

  updateTabScrollButtons();

  if (nextPane.activeTabId) {
    // switchToTab ends with renderTabBar(); rendering here too would flash a
    // bar with no active tab (activeTabId is still null at this point).
    switchToTab(nextPane.activeTabId);
  } else {
    renderTabBar();
    document.getElementById("editor").value = "";
    updateDocumentStats();
  }

  // Focus the pane's editor only if focus isn't already inside the pane —
  // when the user clicked straight into the textarea, yanking focus would
  // move their caret (and mid-interleave it used to steal focus entirely).
  if (!nextPane.containerEl.contains(document.activeElement)) {
    nextPane.editorEl.focus();
  }
}


// ===== INITIALIZATION =====

async function initialize() {
  try {
    await loadScript("/js/marked.min.js");
    configureMarked();

    const settings = await apiFetch("/api/settings");

    // Create the initial pane before any other operations attempt to access the editor DOM node!
    createPane();

    currentUserCss = settings.userCss || "";
    setPreviewStyleUserCss(currentUserCss); // WYSIWYG shares the preview's CSS
    currentSpellCheck = settings.spellCheck ?? true;
    richTextMode = settings.richTextMode ?? true;
    currentNumberSections = settings.numberSections ?? true;
    currentAutoSave = settings.useAutoSave ?? false;
    currentSmartQuotes = settings.smartQuotes ?? false;
    currentBibPath = settings.cslJsonPath || null;
    currentCslPath = settings.cslStylePath || null;
    currentPandocRefDocPath = settings.pandocRefDocPath || null;
    currentUserNickname = settings.userNickname || "";
    currentDocumentLanguage = settings.documentLanguage || "English";
    searchZotero = settings.searchZotero ?? true;
    document.getElementById("search-zotero").checked = searchZotero;
    currentGraphFolderColors = settings.graphFolderColors || [
      {folder: "annotations", color: "#52c41a"},
      {folder: "thesis", color: "#e94b3c"},
      {folder: "thoughts", color: "#ffc107"}
    ];
    // Update the graph module's settings
    graphFolderColors.splice(0, graphFolderColors.length, ...currentGraphFolderColors);
    applySpellCheck();

    let vaultPath = settings.vaultPath;

    if (!vaultPath) {
      const result = await apiPost("/api/pick-folder", {
        prompt: "Select your Markdown vault folder",
      });
      if (!result.path) {
        showStatus("No vault selected. Please reload.");
        return;
      }
      vaultPath = result.path;
      await apiPost("/api/settings", { vaultPath, userCss: currentUserCss });
    }

    currentVaultPath = vaultPath;
    document.getElementById("vault-path-display").textContent = vaultPath;

    setupEventListeners();
    restoreUiState(settings);

    // Tabs to reopen: those of the saved pane(s) — a split layout saved by an
    // older version opens all its tabs in the one pane — or the old
    // openFiles/lastOpenFile settings.
    const layoutPanes = settings.panes || [];
    const openFilesToPrefetch = [];
    if (layoutPanes.length > 0) {
      layoutPanes.forEach((lp) => {
        if (lp.tabs) {
          lp.tabs.forEach((path) => {
            if (!openFilesToPrefetch.includes(path)) {
              openFilesToPrefetch.push(path);
            }
          });
        }
      });
    } else {
      const lastOpenFile = settings.lastOpenFile;
      openFilesToPrefetch.push(...(settings.openFiles || (lastOpenFile ? [lastOpenFile] : [])));
    }

    // These startup steps are independent — run them concurrently instead of
    // awaiting each in turn. The open files are prefetched in the same batch.
    const [, , , results] = await Promise.all([
      refreshFileTree(),
      buildLinkIndex(),
      loadCitations(),
      openFilesToPrefetch.length > 0
        ? Promise.allSettled(
            openFilesToPrefetch.map((path) =>
              path === GRAPH_TAB_PATH ? "" : apiFetch(`/api/read-file?path=${encodeURIComponent(path)}`),
            ),
          )
        : Promise.resolve([]),
    ]);
    initializeFileWatcher();
    checkGitRepo();

    isInitialized = true;

    // Map fetched contents by file path
    const fileContents = {};
    if (openFilesToPrefetch.length > 0) {
      openFilesToPrefetch.forEach((path, i) => {
        const res = results[i];
        if (res && res.status === "fulfilled") {
          fileContents[path] = res.value.content;
        } else {
          fileContents[path] = "";
        }
      });
    }

    {
      const lastOpenFile = settings.lastOpenFile;
      const pane = panes[0];
      pane.tabs = [];

      openFilesToPrefetch.forEach((path) => {
        const mediaType = mediaTypeForPath(path);
        if (path === GRAPH_TAB_PATH) {
          pane.tabs.push({ id: `tab-${++tabCounter}`, path, isGraph: true, isDirty: false, content: "" });
        } else if (mediaType) {
          pane.tabs.push({
            id: `tab-${++tabCounter}`,
            path,
            isMedia: true,
            mediaType,
            isDirty: false,
            edited: true, // restored from last session: keep on file-browser clicks
            content: "",
          });
        } else {
          const content = fileContents[path] || "";
          pane.tabs.push({
            id: `tab-${++tabCounter}`,
            path,
            isDirty: false,
            edited: true, // restored from last session: keep on file-browser clicks
            content,
            undoStack: [{ value: content, start: 0, end: 0 }],
            redoStack: [],
          });
        }
      });

      if (pane.tabs.length > 0) {
        const activeTab =
          pane.tabs.find((t) => t.path === lastOpenFile) || pane.tabs[pane.tabs.length - 1];
        pane.activeTabId = activeTab.id;
        pane.currentFilePath = activeTab.path;
      }

      // Load into globals
      tabs = pane.tabs;
      activeTabId = null; // Set to null temporarily to force switchToTab rendering logic
      currentFilePath = pane.currentFilePath;
      isDirty = pane.isDirty;
      undoStack = pane.activeTabId
        ? pane.tabs.find((t) => t.id === pane.activeTabId)?.undoStack || []
        : [];
      redoStack = [];

      renderTabBar();
      updateTabScrollButtons();

      if (pane.activeTabId) {
        switchToTab(pane.activeTabId);
      } else {
        document.getElementById("editor").value = "";
        updateDocumentStats();
      }
    }

    if (!currentFilePath) showStatus("Ready");
  } catch (error) {
    console.error("Init failed:", error);
    showStatus(`Error: ${error.message || error}`);
  }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      resolve();
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

// ===== VAULT PICKER =====

async function changeVaultFolder() {
  const result = await apiPost("/api/pick-folder", { prompt: "Select your Markdown vault folder" });
  if (!result.path) return;

  currentVaultPath = result.path;
  document.getElementById("vault-path-display").textContent = result.path;
  await apiPost("/api/settings", { vaultPath: result.path, userCss: currentUserCss });
  await refreshFileTree();
  await buildLinkIndex();
  closeFile();
}

// ===== EVENT LISTENERS =====

// In the desktop app the File menu replaces some buttons (styles.css).
function markDesktopApp() {
  document.body.classList.add("desktop-app");
}
if (window.pywebview) markDesktopApp();
else window.addEventListener("pywebviewready", markDesktopApp, { once: true });

function setupEventListeners() {
  initResizableHandles();

  window.addEventListener("resize", updateTabScrollButtons, { passive: true });

  document.getElementById("file-tree-container").addEventListener("keydown", onFileTreeKeydown);

  // Capture phase: otherwise the suggestions popup takes it as accepting (Tab).
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Tab" || !e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      // Dialogs act on the document behind them: keep it in place.
      if (!document.querySelector("dialog[open]")) switchToNextTab();
    },
    true,
  );

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "/") {
      e.preventDefault();
      const pane = panes.find((p) => p.id === activePaneId);
      if (pane) toggleWysiwygForPane(pane);
    }
    const fileCommand = fileCommandForKey(e);
    if (fileCommand) {
      e.preventDefault();
      if (!e.repeat) runFileCommand(fileCommand);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "f") {
      e.preventDefault();
      openEditorSearch();
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "h") {
      e.preventDefault();
      if (document.getElementById("editor-search-panel").style.display !== "none") {
        toggleEditorReplace();
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "m" || e.key === "M")) {
      e.preventDefault();
      insertComment();
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "t" || e.key === "T")) {
      e.preventDefault();
      openTableDialog();
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      insertLink();
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "n" || e.key === "N")) {
      e.preventDefault();
      insertFootnote();
    }
    // AI assist actions, grouped under Cmd/Ctrl+Shift.
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "p" || e.key === "P")) {
      e.preventDefault();
      runProofread();
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "l" || e.key === "L")) {
      e.preventDefault();
      runTranslate();
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "g" || e.key === "G")) {
      e.preventDefault();
      runSuggestTags();
    }
  });

  document.getElementById("close-table").addEventListener("click", closeTableDialog);
  document.getElementById("table-cancel-btn").addEventListener("click", closeTableDialog);
  document.getElementById("table-insert-btn").addEventListener("click", insertTableFromDialog);
  document.getElementById("table-cols").addEventListener("input", () => renderTableAlignControls());

  document.querySelectorAll(".sidebar-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchSidebarTab(btn.dataset.tab));
  });

  document.getElementById("search-input").addEventListener("input", onSearchInput);
  document.getElementById("search-input").addEventListener("keydown", onSearchKeydown);
  document.querySelectorAll("#search-mode button").forEach((btn) => {
    btn.addEventListener("click", () => setSearchMode(btn.dataset.mode));
  });
  document.getElementById("search-zotero").addEventListener("change", onSearchZoteroChange);

  document.getElementById("new-file-btn").addEventListener("click", promptNewFile);
  document.getElementById("new-folder-btn").addEventListener("click", promptNewFolder);
  document.getElementById("graph-btn").addEventListener("click", openGraphTab);
  document.getElementById("change-vault-btn").addEventListener("click", changeVaultFolder);
  document.getElementById("settings-btn").addEventListener("click", async (e) => {
    if (!e.metaKey) {
      openSettingsDialog();
      return;
    }
    try {
      await apiPost("/api/open-settings-file");
    } catch (err) {
      showStatus(`Could not open the settings file: ${apiErrorMessage(err)}`, true);
    }
  });
  document.getElementById("ai-model-select").addEventListener("change", (e) => {
    // "Add a model…" isn't a choice: go back to the model shown before.
    if (e.target.value === "__add_new__") {
      e.target.value = e.target.dataset.shown;
      openAiModelDialog();
    } else {
      e.target.dataset.shown = e.target.value;
    }
  });
  document.getElementById("remove-ai-model-btn").addEventListener("click", removeAiModel);
  document.getElementById("close-ai-model").addEventListener("click", closeAiModelDialog);
  document.getElementById("cancel-ai-model-btn").addEventListener("click", closeAiModelDialog);
  document.getElementById("save-ai-model-btn").addEventListener("click", saveAiModel);
  document.getElementById("ai-model-preset").addEventListener("change", applyAiPreset);
  document.getElementById("help-btn").addEventListener("click", openHelpDialog);
  document.getElementById("close-help").addEventListener("click", closeHelpDialog);
  document.getElementById("close-proofread").addEventListener("click", closeProofreadPanel);
  // Delegated: the Apply button replaces the passage; clicking elsewhere on a
  // suggestion highlights its source passage in the editor.
  document.getElementById("proofread-list").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-original]");
    if (!li) return;
    if (e.target.closest(".proofread-apply")) {
      applyProofreadSuggestion(li);
    } else {
      highlightProofreadSnippet(li.dataset.original, li);
    }
  });
  document.getElementById("insert-translation-btn").addEventListener("click", insertTranslationBelow);
  document
    .getElementById("editor-search-input")
    .addEventListener("keydown", handleEditorSearchKeydown);
  document
    .getElementById("editor-replace-input")
    .addEventListener("keydown", handleEditorSearchKeydown);
  document.getElementById("editor-search-prev-btn").addEventListener("click", editorSearchPrevious);
  document.getElementById("editor-search-next-btn").addEventListener("click", editorSearchNext);
  document
    .getElementById("editor-search-toggle-replace-btn")
    .addEventListener("click", toggleEditorReplace);
  document
    .getElementById("editor-search-replace-btn")
    .addEventListener("click", editorReplaceCurrent);
  document
    .getElementById("editor-search-replace-all-btn")
    .addEventListener("click", editorReplaceAll);
  document.getElementById("editor-search-close-btn").addEventListener("click", closeEditorSearch);
  document.getElementById("close-settings").addEventListener("click", cancelSettings);
  document.getElementById("cancel-settings-btn").addEventListener("click", cancelSettings);
  document.getElementById("save-settings-btn").addEventListener("click", saveSettings);

  document.getElementById("pick-vault-btn")?.addEventListener("click", pickVaultFolder);
  document
    .getElementById("pick-bib-btn")
    ?.addEventListener("click", () =>
      pickFileForSetting(
        "bib-path-display",
        ["json", "bib"],
        "Select bibliography file (CSL JSON or BibTeX)",
      ),
    );
  document.getElementById("clear-bib-btn")?.addEventListener("click", () => {
    document.getElementById("bib-path-display").textContent = "None selected";
  });
  document
    .getElementById("pick-csl-btn")
    ?.addEventListener("click", () =>
      pickFileForSetting("csl-path-display", ["csl"], "Select CSL style file (.csl)"),
    );
  document.getElementById("clear-csl-btn")?.addEventListener("click", () => {
    document.getElementById("csl-path-display").textContent = "None selected (defaults to APA)";
  });
  document
    .getElementById("pick-pandoc-ref-doc-btn")
    ?.addEventListener("click", () =>
      pickFileForSetting(
        "pandoc-ref-doc-display",
        ["docx"],
        "Select Pandoc reference document (.docx)",
      ),
    );
  document.getElementById("clear-pandoc-ref-doc-btn")?.addEventListener("click", () => {
    document.getElementById("pandoc-ref-doc-display").textContent = "None selected";
  });

  document.getElementById("settings-dialog").addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeSettingsDialog();
  });

}

// ===== FILE DRAG =====

// Repoint open tabs after a file/folder is renamed or moved. Handles a moved
// folder by remapping every open tab whose path sits under the old folder path.
function remapTabPaths(oldPath, newPath) {
  tabs.forEach((t) => {
    if (t.path === oldPath) {
      t.path = newPath;
    } else if (t.path && t.path.startsWith(oldPath + "/")) {
      t.path = newPath + t.path.slice(oldPath.length);
    } else {
      return;
    }
    if (t.id === activeTabId) currentFilePath = t.path;
  });
}

// Express `toFile` as a path relative to `fromFile`'s directory (both absolute
// vault paths), e.g. /v/a/note.md + /v/images/x.png -> ../images/x.png. Used to
// build Markdown image/link paths when dropping a file into the editor. With no
// open document, fall back to the vault-relative path.
function relativeVaultPath(fromFile, toFile) {
  if (!fromFile) {
    return currentVaultPath && toFile.startsWith(currentVaultPath + "/")
      ? toFile.slice(currentVaultPath.length + 1)
      : toFile;
  }
  const fromDir = fromFile.split("/").slice(0, -1);
  const to = toFile.split("/");
  let i = 0;
  while (i < fromDir.length && i < to.length - 1 && fromDir[i] === to[i]) i++;
  const up = fromDir.slice(i).map(() => "..");
  return up.concat(to.slice(i)).join("/");
}

// A drop can be followed by a click event on the element under the pointer
// (when the drag started and ended within it), which would open the file or
// toggle the folder there. Swallow only that click: it is dispatched right
// after mouseup, before any timer runs.
function swallowClickAfterDrag() {
  const stop = (e) => {
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}

// Within this many pixels of the editor's top or bottom edge, dragging a file
// scrolls the editor.
const DROP_AUTOSCROLL_ZONE = 40;

// The visible (and scrolling) editing area: the formatted view or the textarea.
function editorDropArea() {
  const root = activeRichHandle() ? getWysiwygRoot(activePane()) : null;
  return root?.closest(".milkdown") || document.getElementById("editor");
}

function addFileMouseDrag(li, filePath, fileName, isDir = false) {
  li.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (e.target.tagName === "INPUT") return;
    // No text selection during the drag. That also stops the click from moving
    // the focus, which a rename field needs in order to finish: move it here.
    e.preventDefault();
    document.activeElement?.blur();

    const startX = e.clientX,
      startY = e.clientY;
    const asBlock = !isDir && mediaTypeForPath(filePath) === "image";
    let started = false,
      ghost = null,
      indicator = null,
      pointer = null,
      autoscrollFrame = 0;

    function clearHighlights() {
      document
        .querySelectorAll(".tree-drop-target")
        .forEach((el) => el.classList.remove("tree-drop-target"));
    }

    function getDropZone(x, y) {
      const el = document.elementFromPoint(x, y);
      // Trash sits in the sidebar footer; check it before the generic
      // sidebar->vault-root zone below.
      if (el?.closest("#trash-btn")) {
        return { destDir: null, dir: null, overEditor: false, trash: true };
      }
      const er = editorDropArea().getBoundingClientRect();
      if (x >= er.left && x <= er.right && y >= er.top && y <= er.bottom) {
        return { destDir: null, dir: null, overEditor: true };
      }
      const dir = el?.closest(".tree-dir");
      if (dir) {
        const destDir =
          dir.querySelector(":scope > ul")?.dataset.path ??
          dir.querySelector("ul")?.dataset.path ??
          null;
        return { destDir, dir, overEditor: false };
      }
      const sidebar = document.getElementById("sidebar");
      const sr = sidebar?.getBoundingClientRect();
      if (sr && x >= sr.left && x <= sr.right && y >= sr.top && y <= sr.bottom) {
        return { destDir: currentVaultPath, dir: null, overEditor: false };
      }
      return { destDir: null, dir: null, overEditor: false };
    }

    // Where the file would land if dropped at (x, y), or null if not in a document.
    function dropTargetAt(x, y) {
      if (isDir || !currentFilePath || !getDropZone(x, y).overEditor) return null;
      const handle = activeRichHandle();
      if (handle) return handle.dropTarget(x, y, asBlock);
      return markdownDropTarget(document.getElementById("editor"), x, y, asBlock);
    }

    function updateDropIndicator() {
      const target = dropTargetAt(pointer.x, pointer.y);
      if (!target) {
        indicator.style.display = "none";
        return;
      }
      const { rect } = target;
      indicator.style.display = "block";
      if (asBlock) {
        // The paragraph's edge may be scrolled out of view.
        const area = editorDropArea().getBoundingClientRect();
        indicator.style.left = rect.left + "px";
        indicator.style.width = rect.right - rect.left + "px";
        indicator.style.top = Math.min(Math.max(rect.top - 1, area.top), area.bottom - 2) + "px";
      } else {
        indicator.style.left = rect.left - 1 + "px";
        indicator.style.top = rect.top + "px";
        indicator.style.height = rect.bottom - rect.top + "px";
      }
    }

    // Pixels per frame to scroll the editor, with the pointer near its top or
    // bottom edge; faster closer to the edge.
    function autoscrollSpeed() {
      if (!dropTargetAt(pointer.x, pointer.y)) return 0;
      const area = editorDropArea().getBoundingClientRect();
      const fromTop = pointer.y - area.top;
      const fromBottom = area.bottom - pointer.y;
      if (fromTop < DROP_AUTOSCROLL_ZONE) return -Math.ceil(((DROP_AUTOSCROLL_ZONE - fromTop) / DROP_AUTOSCROLL_ZONE) * 14);
      if (fromBottom < DROP_AUTOSCROLL_ZONE) return Math.ceil(((DROP_AUTOSCROLL_ZONE - fromBottom) / DROP_AUTOSCROLL_ZONE) * 14);
      return 0;
    }

    function autoscroll() {
      const speed = autoscrollSpeed();
      if (!speed) {
        autoscrollFrame = 0;
        return;
      }
      editorDropArea().scrollTop += speed;
      updateDropIndicator();
      autoscrollFrame = requestAnimationFrame(autoscroll);
    }

    function onMove(e) {
      if (!started) {
        if (Math.abs(e.clientX - startX) < 5 && Math.abs(e.clientY - startY) < 5) return;
        started = true;
        ghost = document.createElement("div");
        ghost.className = "drag-ghost";
        ghost.innerHTML = isDir ? ICON_FOLDER_CLOSED : getFileIcon(fileName);
        ghost.appendChild(document.createTextNode(" " + fileName));
        document.body.appendChild(ghost);
        indicator = document.createElement("div");
        indicator.className = `editor-drop-indicator ${asBlock ? "is-line" : "is-caret"}`;
        document.body.appendChild(indicator);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        document.body.classList.add("dragging-file");
      }
      ghost.style.left = e.clientX + 14 + "px";
      ghost.style.top = e.clientY - 10 + "px";
      clearHighlights();
      const { dir, trash } = getDropZone(e.clientX, e.clientY);
      if (trash) document.getElementById("trash-btn")?.classList.add("tree-drop-target");
      else if (dir) dir.classList.add("tree-drop-target");
      pointer = { x: e.clientX, y: e.clientY };
      updateDropIndicator();
      if (!autoscrollFrame && autoscrollSpeed()) autoscrollFrame = requestAnimationFrame(autoscroll);
    }

    function endDrag() {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.removeEventListener("keydown", onKey, true);
      if (!started) return false;
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      document.body.classList.remove("dragging-file");
      ghost?.remove();
      indicator?.remove();
      removeDropMirror();
      cancelAnimationFrame(autoscrollFrame);
      clearHighlights();
      return true;
    }

    // Escape cancels the drag: nothing is moved.
    function onKey(e) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (endDrag()) swallowClickAfterDrag();
      runPendingTreeRefresh();
    }

    async function onUp(e) {
      const target = started ? dropTargetAt(e.clientX, e.clientY) : null;
      if (!endDrag()) return;
      swallowClickAfterDrag();

      const { destDir, overEditor, trash } = getDropZone(e.clientX, e.clientY);
      if (!trash && !destDir) runPendingTreeRefresh(); // e.g. dropped into the editor

      if (trash) {
        try {
          await trashPath(filePath);
        } catch (err) {
          showStatus(`Trash failed: ${apiErrorMessage(err)}`, true);
          runPendingTreeRefresh();
        }
        return;
      }

      if (overEditor) {
        if (isDir) return; // dropping a folder into the editor is meaningless
        if (!target) {
          showStatus("Open a document first", true);
          return;
        }
        const ext = fileName.split(".").pop().toLowerCase();
        // `![](a b.png)` isn't valid Markdown: a path has no spaces.
        const relPath = relativeVaultPath(currentFilePath, filePath).replace(/ /g, "%20");
        let snippet;
        if (asBlock) {
          // Images embed as a Markdown image, relative to the current document.
          snippet = `![](${relPath})`;
        } else if (ext === "md" || ext === "html" || ext === "htm") {
          // Notes/pages link as a wikilink (resolved elsewhere in the app).
          snippet = `[[${fileName.replace(/\.(md|html?)$/i, "")}]]`;
        } else {
          // Everything else (pdf, …): a plain relative link.
          snippet = `[${fileName}](${relPath})`;
        }
        const handle = activeRichHandle();
        if (handle) {
          handle.insertAt(target.pos, snippet, asBlock);
          flushRichText();
          handle.focus();
        } else {
          const editor = document.getElementById("editor");
          snapshotForUndo();
          editorReplace(editor, target.pos, target.pos, asBlock ? blockInsertText(editor.value, target.pos, snippet) : snippet);
        }
        return;
      }

      if (!destDir) return;
      const srcParent = filePath.split("/").slice(0, -1).join("/");
      if (srcParent === destDir) {
        showStatus(`"${fileName}" is already in this folder`);
        runPendingTreeRefresh();
        return;
      }
      if (isDir && (destDir === filePath || destDir.startsWith(filePath + "/"))) {
        showStatus("Cannot move a folder into itself", true);
        runPendingTreeRefresh();
        return;
      }

      try {
        const result = await apiPost("/api/move-file", { src_path: filePath, dest_dir: destDir });
        const newPath = result.path;
        remapTabPaths(filePath, newPath);
        renderTabBar();
        // Open the destination folder, so the moved item is visible there.
        await refreshFileTree({ expand: destDir === currentVaultPath ? [] : [destDir] });
        await buildLinkIndex(); // the index stores note paths
        const destName = destDir === currentVaultPath ? "the vault's top level" : `${destDir.split("/").pop()}/`;
        showStatus(`Moved "${fileName}" to ${destName}`);
        handleGitResult(result.git);
      } catch (err) {
        showStatus(`Move failed: ${apiErrorMessage(err)}`, true);
        runPendingTreeRefresh();
      }
    }

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.addEventListener("keydown", onKey, true);
  });
}

// ===== RESIZE HANDLES =====

function startDrag(handle, startPos, onDrag, onEnd, axis = "x") {
  handle.classList.add("dragging");
  document.body.style.cursor = axis === "y" ? "row-resize" : "col-resize";
  document.body.style.userSelect = "none";

  function onMove(e) {
    onDrag((axis === "y" ? e.clientY : e.clientX) - startPos);
  }
  function onUp() {
    handle.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    if (onEnd) onEnd();
  }
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function initResizableHandles() {
  const sidebar = document.getElementById("sidebar");
  const sidebarHandle = document.getElementById("sidebar-resize");
  sidebarHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startWidth = sidebar.getBoundingClientRect().width;
    startDrag(
      sidebarHandle,
      e.clientX,
      (dx) => {
        const newWidth = Math.max(160, Math.min(480, startWidth + dx));
        sidebar.style.flex = `0 0 ${newWidth}px`;
      },
      () => {
        updateTabScrollButtons();
        saveUiState();
      },
    );
  });
}

// ===== FILE TREE =====

// A refresh asked for while the user is renaming or dragging in the tree
// would destroy the rename field or the dragged row; it waits until then.
let treeRefreshPending = false;

function fileTreeBusy() {
  return (
    !!document.querySelector("#file-tree .tree-rename-input") ||
    document.body.classList.contains("dragging-file")
  );
}

function runPendingTreeRefresh() {
  if (treeRefreshPending && !fileTreeBusy()) {
    treeRefreshPending = false;
    refreshFileTree();
  }
}

function expandedTreeDirs() {
  return [...document.querySelectorAll("#file-tree li.tree-dir:not(.collapsed) > ul[data-path]")].map(
    (ul) => ul.dataset.path,
  );
}

// Redraw the tree from disk, keeping the open folders (plus `expand`) open
// and the scroll position. Everything is fetched first and drawn in one go,
// so the tree doesn't flicker or briefly collapse.
async function refreshFileTree({ expand = [] } = {}) {
  if (fileTreeBusy()) {
    treeRefreshPending = true;
    return;
  }
  const container = document.getElementById("file-tree-container");
  const scrollTop = container.scrollTop;
  const open = [...new Set([...expandedTreeDirs(), ...expand])];
  try {
    const [nodes, ...lists] = await Promise.all([
      apiFetch(`/api/list-vault?path=${encodeURIComponent(currentVaultPath)}`),
      // A folder that no longer exists just stays closed.
      ...open.map((dir) => apiFetch(`/api/list-dir?path=${encodeURIComponent(dir)}`).catch(() => null)),
    ]);
    if (fileTreeBusy()) {
      treeRefreshPending = true;
      return;
    }
    fileTreeCache = nodes;
    renderFileTree(nodes);
    // Parents first: a subfolder's <ul> exists once its parent is drawn.
    const byDepth = open.map((dir, i) => [dir, lists[i]]).sort((a, b) => a[0].length - b[0].length);
    for (const [dir, children] of byDepth) {
      if (!children) continue;
      const ul = [...document.querySelectorAll("#file-tree ul[data-path]")].find(
        (u) => u.dataset.path === dir,
      );
      if (!ul) continue;
      renderFileTree(children, ul);
      ul.dataset.loaded = "true";
      ul.closest(".tree-dir")?.classList.remove("collapsed");
    }
    if (currentFilePath) await revealFileInTree(currentFilePath);
    container.scrollTop = scrollTop;
  } catch (error) {
    console.error("Failed to refresh file tree:", error);
  }
}

async function revealFileInTree(filePath) {
  if (!filePath || !currentVaultPath) return;
  const relative = filePath.startsWith(currentVaultPath)
    ? filePath.slice(currentVaultPath.length).replace(/^\//, "")
    : filePath;
  const segments = relative.split("/");
  if (segments.length <= 1) return;

  let dirPath = currentVaultPath;
  for (let i = 0; i < segments.length - 1; i++) {
    dirPath = dirPath + "/" + segments[i];
    let nestedUl = null;
    for (const ul of document.querySelectorAll("#file-tree-container ul[data-path]")) {
      if (ul.dataset.path === dirPath) {
        nestedUl = ul;
        break;
      }
    }
    if (!nestedUl) continue;
    const dirLi = nestedUl.closest(".tree-dir");
    if (!dirLi) continue;
    if (dirLi.classList.contains("collapsed")) dirLi.classList.remove("collapsed");
    if (!nestedUl.dataset.loaded) {
      const children = await apiFetch(`/api/list-dir?path=${encodeURIComponent(dirPath)}`);
      renderFileTree(children, nestedUl);
      nestedUl.dataset.loaded = "true";
    }
  }
}

// Arrow up/down in the focused file tree opens the previous/next visible file.
// Loads are serialized and only the latest target is opened, so holding an
// arrow key skips over files instead of queueing a load for each one.
let fileTreeNavTarget = null;
let fileTreeNavBusy = false;

function onFileTreeKeydown(e) {
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  if (e.target.closest("input")) return; // inline rename / new-file input
  e.preventDefault();

  const container = document.getElementById("file-tree-container");
  // offsetParent is null for items hidden inside collapsed folders.
  const items = [...container.querySelectorAll(".file-item")].filter((el) => el.offsetParent !== null);
  if (items.length === 0) return;
  const idx = items.findIndex((el) => el.classList.contains("active"));
  let next;
  if (idx === -1) next = e.key === "ArrowDown" ? 0 : items.length - 1;
  else next = Math.max(0, Math.min(items.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
  if (next === idx) return;

  // Move the highlight right away so repeated presses step from here.
  items.forEach((el, i) => el.classList.toggle("active", i === next));
  items[next].scrollIntoView({ block: "nearest" });
  fileTreeNavTarget = items[next].dataset.path;
  openFileTreeNavTarget();
}

async function openFileTreeNavTarget() {
  if (fileTreeNavBusy) return;
  fileTreeNavBusy = true;
  while (fileTreeNavTarget) {
    const path = fileTreeNavTarget;
    fileTreeNavTarget = null;
    await loadFile(path, { replaceUnedited: true });
  }
  fileTreeNavBusy = false;
}

function renderFileTree(nodes, container = null) {
  if (!container) {
    container = document.getElementById("file-tree");
    container.innerHTML = "";
  }

  nodes.forEach((node) => {
    const li = document.createElement("li");
    if (node.is_dir) {
      li.className = "tree-dir collapsed";
      const label = document.createElement("div");
      label.className = "tree-label";
      label.innerHTML = `<span class="tree-chevron">${ICON_CHEVRON}</span><span class="tree-folder-icon">${ICON_FOLDER_CLOSED}${ICON_FOLDER_OPEN}</span>`;
      const nameSpan = document.createElement("span");
      nameSpan.className = "tree-item-name";
      nameSpan.textContent = node.name;
      label.appendChild(nameSpan);
      const nested = document.createElement("ul");
      nested.dataset.path = node.path;
      label.addEventListener("click", async (e) => {
        e.stopPropagation();
        const isCollapsed = li.classList.contains("collapsed");
        li.classList.toggle("collapsed");
        if (isCollapsed && !nested.dataset.loaded) {
          const children = await apiFetch(`/api/list-dir?path=${encodeURIComponent(node.path)}`);
          renderFileTree(children, nested);
          nested.dataset.loaded = "true";
        }
      });
      nameSpan.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startInlineRename(nameSpan, node.path);
      });
      addHoverRename(nameSpan, node.path);
      addFileMouseDrag(label, node.path, node.name, true);
      li.appendChild(label);
      li.appendChild(nested);
    } else {
      li.className = "file-item";
      li.dataset.path = node.path;
      const iconEl = document.createElement("span");
      iconEl.className = "tree-file-icon";
      iconEl.innerHTML = getFileIcon(node.name);
      const nameEl = document.createElement("span");
      nameEl.className = "tree-item-name";
      nameEl.textContent = node.name;
      li.appendChild(iconEl);
      li.appendChild(nameEl);
      li.addEventListener("click", (e) => {
        // Cmd+click: open the rendered file in a new window instead of a tab.
        if (e.metaKey && !mediaTypeForPath(node.path)) {
          // Size/position features make browsers open a separate window (not
          // a tab), placed beside this one so both can be seen side by side.
          const w = 900;
          const right = window.screenX + window.outerWidth;
          const left = right + w <= screen.availWidth ? right : Math.max(0, window.screenX - w);
          const popup = window.pywebview
            ? null
            : window.open(
                "",
                "_blank",
                `popup,width=${w},height=${window.outerHeight},left=${left},top=${window.screenY}`
              );
          openFileInHtmlWindow(node.path, popup);
          return;
        }
        loadFile(node.path, { replaceUnedited: true });
      });
      nameEl.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startInlineRename(nameEl, node.path);
      });
      addHoverRename(nameEl, node.path);
      addFileMouseDrag(li, node.path, node.name);
    }
    container.appendChild(li);
  });

  if (currentFilePath) {
    document.querySelectorAll(".file-item").forEach((item) => {
      item.classList.toggle("active", item.dataset.path === currentFilePath);
    });
  }
}

// ===== TABS =====

function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function renderTabBar() {
  const bar = document.getElementById("editor-tab-bar");
  bar.innerHTML = "";
  tabs.forEach((tab) => {
    const el = document.createElement("div");
    el.className = "editor-tab" + (tab.id === activeTabId ? " active" : "");
    el.dataset.tabId = tab.id;

    const nameEl = document.createElement("span");
    nameEl.className = "tab-filename" + (tab.isDirty ? " tab-dirty" : "");
    nameEl.textContent = tab.isGraph ? "Graph" : tab.path.split("/").pop();
    nameEl.title = tab.isGraph ? "Graph visualization" : tab.path;
    el.appendChild(nameEl);

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.title = "Close tab";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    });
    el.appendChild(closeBtn);

    el.addEventListener("click", () => switchToTab(tab.id));
    bar.appendChild(el);
  });

  bar.querySelector(".editor-tab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
  updateTabScrollButtons();
}

// Show the scroll arrows only when tabs overflow, and only for directions
// that can still be scrolled.
function updateTabScrollButtons() {
  const bar = document.getElementById("editor-tab-bar");
  const left = document.getElementById("tab-scroll-left");
  const right = document.getElementById("tab-scroll-right");
  if (!bar || !left || !right) return;

  const overflowing = bar.scrollWidth - bar.clientWidth > 1;
  // scrollLeft can be fractional; allow a 1px tolerance at each end.
  const atStart = bar.scrollLeft <= 1;
  const atEnd = bar.scrollLeft >= bar.scrollWidth - bar.clientWidth - 1;

  left.hidden = !overflowing || atStart;
  right.hidden = !overflowing || atEnd;
}

function scrollTabBar(direction) {
  const bar = document.getElementById("editor-tab-bar");
  if (!bar) return;
  bar.scrollBy({ left: direction * bar.clientWidth * 0.7, behavior: "smooth" });
}

// The note last shown in the editor, for the graph to mark.
let lastDocumentPath = null;

async function switchToTab(tabId) {
  if (tabId === activeTabId) return;
  // Cancellation token: a newer switch bumps the counter, and this run's
  // post-await continuations bail out instead of clobbering the newer state.
  const gen = ++tabSwitchGen;

  // Stop graph simulation if one is running
  if (graphCleanup) {
    graphCleanup();
    graphCleanup = null;
  }

  if (activeTabId !== null) {
    const cur = getActiveTab();
    if (cur && !cur.isGraph && !cur.isMedia) {
      lastDocumentPath = cur.path; // marked in the graph as the current note
      clearTimeout(autoSaveDebounceTimer);
      clearTimeout(undoDebounceTimer);
      cur.content = getEditorContent();
      cur.isDirty = isDirty;
      cur.undoStack = undoStack.slice();
      cur.redoStack = redoStack.slice();
      if (cur.isDirty) {
        // Background write: the tab model already holds the content, and
        // awaiting here would let another switch interleave mid-handoff.
        const written = cur.content;
        queueWriteFile(cur.path, written)
          .then(() => {
            // Only mark clean if nothing was typed since this write was queued.
            if (cur.content === written) {
              cur.isDirty = false;
              renderTabBar();
            }
          })
          .catch((e) => console.error("Auto-save on tab switch failed:", e));
      }
    }
  }

  activeTabId = tabId;
  const tab = tabs.find((t) => t.id === tabId);

  const editor = document.getElementById("editor");
  const tabBar = document.getElementById("editor-tab-bar");

  const graphContainer = document.getElementById("graph-container");
  const mediaContainer = document.getElementById("media-container");
  const activePaneForView = panes.find((p) => p.id === activePaneId);

  if (tab.isMedia) {
    // Show an image/PDF in the read-only viewer; hide editor, preview, graph.
    currentFilePath = null;
    isDirty = false;
    editor.style.display = "none";
    setWysiwygViewVisible(activePaneForView, false);
    if (graphContainer) graphContainer.style.display = "none";
    renderEditorCommentGutter(); // clear comment balloons from the previous doc
    showMediaContainer(tab);
    updateDocumentStats();
    await revealFileInTree(tab.path);
    if (gen !== tabSwitchGen) return; // a newer switch took over
    document.querySelectorAll(".file-item").forEach((item) => {
      item.classList.toggle("active", item.dataset.path === tab.path);
    });
  } else if (tab.isGraph) {
    // Show graph tab
    editor.style.display = "none";
    setWysiwygViewVisible(activePaneForView, false);
    if (mediaContainer) mediaContainer.style.display = "none";
    if (graphContainer) {
      graphContainer.style.display = "flex";
      graphContainer.innerHTML = ""; // Clear old graph
    }
    currentFilePath = null;
    isDirty = false;
    renderEditorCommentGutter(); // clear comment balloons from the previous doc

    updateDocumentStats();

    // Render the graph
    const linkIndex = {
      notes: noteIndexCache,
      tag_index: tagIndexCache,
      backlinks: backlinksCache,
      records: recordsCache,
      vaultPath: currentVaultPath,
    };

    const onDocClick = (noteKey) => {
      const path = noteIndexCache[noteKey];
      if (path) loadFile(path);
    };

    // An open note's text may have unsaved edits: use that rather than the file.
    const loadNoteText = async (noteKey) => {
      const path = noteIndexCache[noteKey];
      const open = tabs.find((t) => t.path === path && !t.isGraph && !t.isMedia);
      if (open) return open.content;
      return (await apiFetch(`/api/read-file?path=${encodeURIComponent(path)}`)).content;
    };

    if (graphContainer) {
      // Record nodes: their details come from the record server (via ours),
      // when the node is hovered.
      const records = {
        load: async (urls) => (await apiPost("/api/records", { urls })).records || {},
        open: (url) => openExternalUrl(url),
      };
      const currentNoteId = Object.keys(noteIndexCache).find((key) => noteIndexCache[key] === lastDocumentPath);
      graphCleanup = renderGraph(graphContainer, linkIndex, onDocClick, loadNoteText, records, { currentNoteId });
    }
  } else {
    // Show document tab
    currentFilePath = tab.path;
    isDirty = tab.isDirty;
    undoStack = tab.undoStack ? tab.undoStack.slice() : [];
    redoStack = tab.redoStack ? tab.redoStack.slice() : [];

    editor.style.display = "block";
    if (graphContainer) graphContainer.style.display = "none";
    if (mediaContainer) mediaContainer.style.display = "none";

    // On a pane switch the pane's own textarea already holds this content;
    // skipping the no-op assignment preserves its caret and scroll position.
    setEditorContent(tab.content);
    // Re-read the bibliography from disk in case it changed externally (e.g.
    // re-exported from Zotero) since it was last loaded.
    await loadCitations();
    if (gen !== tabSwitchGen) return; // a newer switch took over
    await applyRichTextMode();
    if (gen !== tabSwitchGen) return;
    updateDocumentStats();
    renderEditorCommentGutter();
    await revealFileInTree(tab.path);
    if (gen !== tabSwitchGen) return;
    document.querySelectorAll(".file-item").forEach((item) => {
      item.classList.toggle("active", item.dataset.path === tab.path);
    });

    await updateTagsBar(tab.path);
    if (gen !== tabSwitchGen) return;
    buildOutline();
    buildLinksPanel();
  }

  renderTabBar();
  saveUiState();
}

// Ctrl-Tab: the next tab to the right, after the last one back to the first.
function switchToNextTab() {
  if (tabs.length < 2) return;
  // A footnote being edited writes itself back when it loses focus: let it do
  // that while its own document is still showing.
  const focused = document.activeElement;
  if (document.getElementById("links-list").contains(focused)) focused.blur();
  closeAutocomplete();
  const current = tabs.findIndex((t) => t.id === activeTabId);
  switchToTab(tabs[(current + 1) % tabs.length].id);
}

async function closeTab(tabId, skipSave = false) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return;

  // Stop graph simulation if closing the graph tab
  if (tab.isGraph && graphCleanup) {
    graphCleanup();
    graphCleanup = null;
  }

  if (!skipSave && !tab.isGraph && !tab.isMedia) {
    if (tabId === activeTabId && isDirty) {
      await saveCurrentFile();
    } else if (tab.isDirty) {
      try {
        await apiPost("/api/write-file", { path: tab.path, content: tab.content });
      } catch (e) {
        console.error("Failed to save on close:", e);
      }
    }
  }

  const idx = tabs.indexOf(tab);
  tabs.splice(idx, 1);

  if (tabId === activeTabId) {
    activeTabId = null;
    if (tabs.length > 0) {
      await switchToTab(tabs[Math.min(idx, tabs.length - 1)].id);
    } else {
      currentFilePath = null;
      isDirty = false;
      exitWysiwyg(panes.find((p) => p.id === activePaneId));
      document.getElementById("note-tags").innerHTML = "";
      document.getElementById("editor").value = "";
      // Restore the editor view in case the closed tab was a media/graph viewer.
      document.getElementById("editor").style.display = "block";
      const mediaContainer = document.getElementById("media-container");
      if (mediaContainer) mediaContainer.style.display = "none";
      updateDocumentStats();
      renderEditorCommentGutter();
      buildOutline();
      buildLinksPanel();
      renderTabBar();
      saveUiState();
    }
  } else {
    renderTabBar();
  }
}

function closeFile() {
  tabs = [];
  activeTabId = null;
  currentFilePath = null;
  isDirty = false;
  exitWysiwyg(panes.find((p) => p.id === activePaneId));
  document.getElementById("note-tags").innerHTML = "";
  document.getElementById("editor").value = "";
  updateDocumentStats();
  renderEditorCommentGutter();
  buildOutline();
  buildLinksPanel();
  renderTabBar();
  saveUiState();
}

// Non-markdown files we can display in a read-only viewer tab.
const MEDIA_TYPES = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  pdf: "pdf",
};

function mediaTypeForPath(path) {
  return MEDIA_TYPES[path.split(".").pop().toLowerCase()] || null;
}

// Open an image/PDF in a read-only viewer tab (no text content, not editable).
async function openMediaTab(path, replaceUnedited = false) {
  const tab = {
    id: `tab-${++tabCounter}`,
    path,
    isMedia: true,
    mediaType: mediaTypeForPath(path),
    isDirty: false,
    content: "",
  };
  if (!(replaceUnedited && replaceUneditedActiveTab(tab))) tabs.push(tab);
  await switchToTab(tab.id);
  showStatus(`Opened: ${path.split("/").pop()}`);
}

// Fill the media container with the current image/PDF (served by /api/image,
// which returns the file bytes with the right MIME type).
function showMediaContainer(tab) {
  const c = document.getElementById("media-container");
  if (!c) return;
  const url = `/api/image?path=${encodeURIComponent(tab.path)}`;
  c.innerHTML =
    tab.mediaType === "pdf"
      ? `<iframe class="media-frame" src="${url}" title="PDF preview"></iframe>`
      : `<img class="media-image" src="${url}" alt="">`;
  c.style.display = "flex";
}

async function openGraphTab() {
  // Check if graph tab already exists
  let graphTab = tabs.find((t) => t.path === GRAPH_TAB_PATH);
  if (!graphTab) {
    // Create a new graph tab
    graphTab = {
      id: ++tabCounter,
      path: GRAPH_TAB_PATH,
      isGraph: true,
      isDirty: false,
      content: "",
    };
    tabs.push(graphTab);
  }
  await switchToTab(graphTab.id);
}

// True if the user changed the active tab's document since it was opened
// (saving doesn't reset this, unlike isDirty). Tabs restored at startup are
// flagged edited too, so they aren't replaced by a file-browser click.
function activeTabWasEdited(tab) {
  if (tab.isGraph) return true; // never replace the graph view
  if (tab.isMedia) return !!tab.edited; // viewers are read-only
  return isDirty || tab.isDirty || !!tab.edited;
}

// Swap the active tab for `newTab` in place when it was only opened to look at,
// so browsing through files doesn't pile up tabs. Returns true if replaced; the
// caller then activates newTab (activeTabId is cleared so no state is saved
// back into the dropped tab).
function replaceUneditedActiveTab(newTab) {
  const cur = getActiveTab();
  if (!cur || activeTabWasEdited(cur)) return false;
  tabs.splice(tabs.indexOf(cur), 1, newTab);
  activeTabId = null;
  return true;
}

// replaceUnedited: open in place of the active tab if it hasn't been edited
// (used for clicks in the file browser).
async function loadFile(path, { replaceUnedited = false } = {}) {
  try {
    const existing = tabs.find((t) => t.path === path);
    if (existing) {
      await switchToTab(existing.id);
      return;
    }

    // Images and PDFs open in a read-only viewer rather than the text editor.
    if (mediaTypeForPath(path)) {
      await openMediaTab(path, replaceUnedited);
      return;
    }

    const result = await apiFetch(`/api/read-file?path=${encodeURIComponent(path)}`);
    const content = result.content;

    if (activeTabId !== null) {
      const cur = getActiveTab();
      if (cur && !cur.isGraph && !cur.isMedia) {
        clearTimeout(autoSaveDebounceTimer);
        clearTimeout(undoDebounceTimer);
        cur.content = getEditorContent();
        cur.isDirty = isDirty;
        cur.undoStack = undoStack.slice();
        cur.redoStack = redoStack.slice();
      }
    }

    // Coming from the graph or a media viewer: back to the editor.
    if (graphCleanup) {
      graphCleanup();
      graphCleanup = null;
    }
    document.getElementById("editor").style.display = "block";
    const graphContainer = document.getElementById("graph-container");
    if (graphContainer) graphContainer.style.display = "none";
    const mediaContainer = document.getElementById("media-container");
    if (mediaContainer) mediaContainer.style.display = "none";

    const tabId = `tab-${++tabCounter}`;
    const initialSnap = { value: content, start: 0, end: 0 };
    const tab = {
      id: tabId,
      path,
      isDirty: false,
      content,
      undoStack: [initialSnap],
      redoStack: [],
    };
    if (!(replaceUnedited && replaceUneditedActiveTab(tab))) tabs.push(tab);

    activeTabId = tabId;
    currentFilePath = path;
    isDirty = false;
    undoStack = [initialSnap];
    redoStack = [];

    setEditorContent(content);
    // Re-read the bibliography from disk in case it changed externally (e.g.
    // re-exported from Zotero) since it was last loaded.
    await loadCitations();
    await applyRichTextMode();
    updateDocumentStats();
    renderEditorCommentGutter();
    await revealFileInTree(path);
    document.querySelectorAll(".file-item").forEach((item) => {
      item.classList.toggle("active", item.dataset.path === path);
    });

    await updateTagsBar(path);
    buildLinksPanel();
    buildOutline();
    showStatus(`Opened: ${path.split("/").pop()}`);
    renderTabBar();
    saveUiState();
  } catch (error) {
    showStatus(`Error loading file: ${error.message || error}`);
  }
}

async function promptNewFile() {
  let input = document.getElementById("new-file-input");
  if (input) {
    input.focus();
    return;
  }
  const fileTree = document.getElementById("file-tree");
  const li = document.createElement("li");
  input = document.createElement("input");
  input.id = "new-file-input";
  input.className = "file-input-inline";
  input.type = "text";
  input.placeholder = "New file name...";
  input.spellcheck = false;

  const handleSave = async () => {
    const fileName = input.value.trim();
    li.remove();
    if (!fileName) return;
    try {
      const fullName = fileName.endsWith(".md") ? fileName : `${fileName}.md`;
      const result = await apiPost("/api/create-file", {
        vault_path: currentVaultPath,
        name: fullName,
      });
      await refreshFileTree();
      await loadFile(result.path);
      await buildLinkIndex();
      showStatus(`Created: ${fullName}`);
    } catch (error) {
      showStatus(`Error: ${error.message || error}`);
    }
  };

  input.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") await handleSave();
    else if (e.key === "Escape") li.remove();
  });
  input.addEventListener("blur", () =>
    setTimeout(() => {
      if (li.parentNode) li.remove();
    }, 100),
  );
  li.appendChild(input);
  fileTree.insertBefore(li, fileTree.firstChild);
  input.focus();
}

async function promptNewFolder() {
  let input = document.getElementById("new-folder-input");
  if (input) {
    input.focus();
    return;
  }
  const fileTree = document.getElementById("file-tree");
  const li = document.createElement("li");
  input = document.createElement("input");
  input.id = "new-folder-input";
  input.className = "file-input-inline";
  input.type = "text";
  input.placeholder = "New folder name...";
  input.spellcheck = false;

  const handleSave = async () => {
    const name = input.value.trim();
    li.remove();
    if (!name) return;
    try {
      await apiPost("/api/create-folder", {
        vault_path: currentVaultPath,
        name,
      });
      await refreshFileTree();
      showStatus(`Created folder: ${name}`);
    } catch (error) {
      showStatus(`Error: ${error.message || error}`);
    }
  };

  input.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") await handleSave();
    else if (e.key === "Escape") li.remove();
  });
  input.addEventListener("blur", () =>
    setTimeout(() => {
      if (li.parentNode) li.remove();
    }, 100),
  );
  li.appendChild(input);
  fileTree.insertBefore(li, fileTree.firstChild);
  input.focus();
}

// ===== EDITOR =====

function getEditorContent() {
  flushRichText();
  return document.getElementById("editor").value;
}

// ===== FORMATTED VIEW: SHARED EDITING HELPERS =====

// Set while the formatted view itself writes into the textarea, so
// onEditorInput doesn't push that text straight back into the view.
let richTextInput = false;

function activePane() {
  return panes.find((p) => p.id === activePaneId) || null;
}

// The formatted view's editing operations when it is showing, else null.
function activeRichHandle() {
  const pane = activePane();
  return pane && isWysiwygActive(pane) ? getWysiwygHandle(pane) : null;
}

// Milkdown reports edits 200 ms after the last keystroke. Write them into
// the textarea now, before the text is saved or used, so none get lost.
function flushRichText() {
  const pane = activePane();
  if (!pane || !isWysiwygActive(pane)) return;
  richTextInput = true;
  try {
    if (flushWysiwygToTextarea(pane)) onEditorInput();
  } finally {
    richTextInput = false;
  }
}

// ---- Finding the formatted view's selection in the Markdown source ----
//
// Compared on letters and digits only. Markdown with no text of its own in
// the formatted view (citations, footnotes, wikilinks, images and comments
// are elements there; front matter isn't shown) and syntax around visible
// text (link addresses, HTML tags, list numbers, {attributes}) is skipped.
const NO_VISIBLE_TEXT = [
  /^---\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/g, // front matter
  /<!--[\s\S]*?-->/g, // comments
  /!\[[^\]]*\]\([^)]*\)/g, // images
  /\^\[(?:[^[\]]|\[[^\]]*\])*\]/g, // inline footnotes
  /\[\^[^\]\s]+\]/g, // footnote references (and definition labels)
  /^\[\^[^\]\s]+\]:.*(?:\n(?: {4}|\t).*)*/gm, // footnote definitions
  /\[\[[^\]]*\]\]/g, // wikilinks
  /\[[^[\]\n]*@[^[\]\n]*\](?![({])/g, // citations
  /\]\([^)]*\)/g, // link addresses
  /\]\{[^}\n]*\}|\{[^}\n]*\}[ \t]*$/gm, // span and heading attributes
  /<(?![a-z][a-z0-9+.-]*:)[^>\n]+>/gi, // HTML tags (not <https://…> addresses, shown as text)
  /^[ \t]*(?:\d+[.)]|[-*+])[ \t]+/gm, // list markers
];

const textKey = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// The Markdown's visible letters and digits (lowercased) and, for each, its
// position in the Markdown.
function visibleKey(markdown) {
  const hidden = new Uint8Array(markdown.length);
  for (const re of NO_VISIBLE_TEXT) {
    for (const m of markdown.matchAll(re)) hidden.fill(1, m.index, m.index + m[0].length);
  }
  let key = "";
  const pos = [];
  for (let i = 0; i < markdown.length; ) {
    const ch = String.fromCodePoint(markdown.codePointAt(i));
    if (!hidden[i] && /[\p{L}\p{N}]/u.test(ch)) {
      for (const c of ch.toLowerCase()) {
        key += c;
        for (let k = 0; k < c.length; k++) pos.push(i);
      }
    }
    i += ch.length;
  }
  return { key, pos, hidden };
}

// Positions of `needle` in `haystack` (overlapping occurrences count).
function occurrences(haystack, needle) {
  const found = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) found.push(i);
  return found;
}

// The Markdown range { start, end } of the formatted view's selection, or
// null if it can't be found (or has no text of its own). The selected text
// is located by the text before it (the visible letters and digits of view
// and Markdown run in parallel), else by searching for it. Whole paragraphs
// or list items selected become their whole Markdown lines (with any
// citation at the start, the closing punctuation, a footnote after it); otherwise the range
// also takes punctuation that was selected at either end and the footnotes
// and citations directly attached to it.
function richSelectionToSource(handle) {
  const value = document.getElementById("editor").value;
  const { text, before, wholeBlocks } = handle.selectionContext();
  const want = textKey(text);
  if (!want) return null;
  const { key, pos, hidden } = visibleKey(value);
  const skipped = textKey(before).length;
  let at = key.startsWith(want, skipped) ? skipped : -1;
  if (at === -1) {
    const hits = occurrences(key, want);
    if (!hits.length) return null;
    const nth = occurrences(textKey(before), want).length;
    at = hits[Math.min(nth, hits.length - 1)];
  }
  const last = at + want.length - 1;
  let start = pos[at];
  let end = pos[last] + (value.codePointAt(pos[last]) > 0xffff ? 2 : 1);

  if (wholeBlocks) {
    // Whole lines: a paragraph's first to last line, or just the selected
    // list items (not the whole list).
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const nl = value.indexOf("\n", end);
    return { start: lineStart, end: nl === -1 ? value.length : nl };
  }
  // Punctuation selected at the ends ("(", "“", ".", "?»"), and elements
  // without text of their own (footnotes, citations) attached to them.
  const lead = text.match(/^[^\p{L}\p{N}]*/u)[0].replace(/\s+/g, "");
  const trail = text.match(/[^\p{L}\p{N}]*$/u)[0].replace(/\s+/g, "");
  for (let k = lead.length - 1; k >= 0 && start > 0; ) {
    if (value[start - 1] === lead[k]) k--;
    else if (!hidden[start - 1] || /\s/.test(value[start - 1])) break;
    start--;
  }
  for (let k = 0; end < value.length; ) {
    if (k < trail.length && value[end] === trail[k]) k++;
    else if (!hidden[end] || /\s/.test(value[end])) break;
    end++;
  }
  return { start, end };
}

// The text an action (proofread, translate, Find in Zotero) works on: the selection,
// or the whole document if nothing is selected, as a range of the Markdown
// source; `text` is what was selected. Null (with a message) if a selection
// in the formatted view can't be found in the Markdown.
function getActionSelection() {
  const editor = document.getElementById("editor");
  const handle = activeRichHandle();
  if (!handle) {
    const { selectionStart: start, selectionEnd: end } = editor;
    if (start === end) return { start: 0, end: editor.value.length, isSelection: false, text: "" };
    return { start, end, isSelection: true, text: editor.value.slice(start, end) };
  }
  flushRichText();
  // Nothing selected: the whole document. (A selection of only a citation
  // or footnote is a selection too, without text: see below.)
  if (!handle.hasSelection()) return { start: 0, end: editor.value.length, isSelection: false, text: "" };
  const { text } = handle.selectionContext();
  const range = richSelectionToSource(handle);
  if (!range) {
    showStatus(
      textKey(text)
        ? "Couldn't find the selected text in the Markdown — select it in the Markdown view (⌘/)"
        : "The selection has no text of its own (only a citation, footnote or image)",
      true,
    );
    return null;
  }
  return { ...range, isSelection: true, text };
}

// For the text actions that work on the Markdown's selection directly
// (Change Case, Prepend/Append Lines): in the formatted view, select the
// matching Markdown range in the (hidden) textarea. False if there is no
// selection (or it can't be found).
function selectSourceOfRichSelection() {
  if (!activeRichHandle()) return true;
  const sel = getActionSelection();
  if (!sel || !sel.isSelection) return false;
  document.getElementById("editor").setSelectionRange(sel.start, sel.end);
  return true;
}

// ===== RICH-TEXT (WYSIWYG) MODE =====
//
// Per pane. Milkdown mounts over the textarea; the textarea stays the source of
// truth (see js/wysiwyg.js). Edits are pushed back through the textarea's own
// `input` handler so nothing downstream needs to know rich-text mode exists.

// Set the active editor's text, mirroring into the rich-text view when it's on
// so tab switches / reloads / reverts stay in sync.
function setEditorContent(content) {
  const editor = document.getElementById("editor");
  if (editor.value !== content) editor.value = content;
  const pane = panes.find((p) => p.id === activePaneId);
  if (pane && isWysiwygActive(pane)) {
    syncWysiwygFromTextarea(pane);
    // switchToTab flips the textarea back to display:block for document tabs.
    setWysiwygViewVisible(pane, true);
    if (activeSidebarTab === "links") buildLinksPanel();
  }
}

function wysiwygButton(pane) {
  return pane.containerEl.querySelector(".wysiwyg-toggle-btn");
}

// Reflect the pane's mode on its toggle button and in the status line.
function updateModeIndicators(pane) {
  const rich = isWysiwygActive(pane);
  const btn = wysiwygButton(pane);
  if (btn) {
    btn.classList.toggle("active", rich);
    btn.title = rich ? "Show the Markdown source (⌘/)" : "Show the formatted document (⌘/)";
  }
  const mode = pane.containerEl.querySelector(".doc-mode");
  if (mode) {
    const doc = !!currentFilePath && pane.id === activePaneId;
    mode.textContent = doc ? (rich ? "Formatted · ⌘/ for Markdown" : "Markdown · ⌘/ for formatted") : "";
  }
}

// Leave rich-text mode (if on). Used when a document is closed out from under
// the pane; the remembered mode (richTextMode) is kept for the next document.
function exitWysiwyg(pane) {
  if (!pane || !isWysiwygActive(pane)) return;
  disableWysiwyg(pane);
  updateModeIndicators(pane);
  if (activeSidebarTab === "links") buildLinksPanel();
}

// Show the active document in the remembered mode (formatted or Markdown).
// Called whenever a document is shown in the pane.
async function applyRichTextMode() {
  const pane = panes.find((p) => p.id === activePaneId);
  if (!pane) return;
  if (currentFilePath && richTextMode && !isWysiwygActive(pane)) await enableRichText(pane);
  else if ((!currentFilePath || !richTextMode) && isWysiwygActive(pane)) await disableWysiwyg(pane);
  updateModeIndicators(pane);
}

// ⌘/ and the toolbar button: switch between the formatted document and its
// Markdown source, and remember the choice.
async function toggleWysiwygForPane(pane) {
  if (isWysiwygBusy(pane)) return;
  if (!currentFilePath) {
    showStatus("Open a document first", true);
    return;
  }
  const toRich = !isWysiwygActive(pane);
  if (toRich) {
    await enableRichText(pane);
  } else {
    await disableWysiwyg(pane);
    pane.editorEl.focus();
  }
  richTextMode = isWysiwygActive(pane);
  updateModeIndicators(pane);
  if (activeSidebarTab === "links") buildLinksPanel();
  apiPost("/api/settings", { richTextMode }).catch(() => {});
}

async function enableRichText(pane) {
  try {
    await enableWysiwyg(pane, {
      onChange: () => {
        // Only the active pane owns the shared editor state; route rich-text
        // edits through the textarea's input handler.
        if (pane.id !== activePaneId) return;
        richTextInput = true;
        try {
          pane.editorEl.dispatchEvent(new Event("input", { bubbles: true }));
        } finally {
          richTextInput = false;
        }
      },
      onOpenWikilink: openWikilink,
      onOpenUrl: (href) => openLink(href),
      onOpenComment: (el, value) => openRichTextComment(el, value),
      onOpenCitation: (el, raw) => editRichTextCitation(el, raw),
      onRender: (root) => {
        rewriteImageSources(root, currentFilePath);
        labelRichTextCitations(root);
      },
      onFootnotesChanged: (focusNum) => {
        const clicked = typeof focusNum === "number" && focusNum > 0;
        if (clicked && activeSidebarTab !== "links") switchSidebarTab("links");
        // Don't rebuild while the user is typing in a footnote field.
        if (activeSidebarTab === "links" && (clicked || !document.getElementById("links-list").contains(document.activeElement))) {
          buildLinksPanel(clicked ? focusNum : undefined);
        }
      },
    });
    const override = parseNumberSectionsOverride(pane.editorEl.value);
    setWysiwygNumberSections(pane, override ?? currentNumberSections);
    // Shortcuts and [[ / # suggestions in the formatted view. Capture phase,
    // so they run before Milkdown's own key handling.
    const wrap = getWysiwygRoot(pane)?.closest(".milkdown-wrap");
    if (wrap) {
      wrap.addEventListener("keydown", (e) => onRichTextKeydown(e, pane), true);
      wrap.addEventListener("keyup", onRichTextKeyup);
      wrap.addEventListener("mousedown", closeAutocomplete);
      wrap.addEventListener("focusout", () => setTimeout(closeAutocomplete, 100));
    }
  } catch (err) {
    console.error("WYSIWYG init failed:", err);
    showStatus("The formatted view failed to load; showing Markdown", true);
  }
}

// ===== CITATIONS IN THE FORMATTED VIEW =====
//
// A Pandoc citation ([see @key, p. 4; -@other]) is one element in the
// formatted view (see wysiwyg-build/src/syntax.js), kept verbatim in the
// Markdown and shown as "(see Author, 2014, p. 4; 2019)".

let citeRefMap = null; // citation key -> CSL item, for the current bibliography
let citeRefMapFor = null;

function bibliographyEntry(key) {
  if (citeRefMap === null || citeRefMapFor !== citeBibData) {
    citeRefMap = new Map((citeBibData || []).map((r) => [r.id, r]));
    citeRefMapFor = citeBibData;
  }
  return citeRefMap.get(key) || null;
}

// The specifier after the key as written ("12", "p. 12", "chap. 3"); a
// bare number or range is a page.
function citationSpecifier(after) {
  const text = after.replace(/^,\s*/, "").trim();
  return /^\d[\d\s,–-]*$/.test(text) ? `p. ${text}` : text;
}

// "(see Abulafia, 2014, p. 12; Mola & Smith, 2003)" for the citation text
// inside the brackets; `missing` when a key isn't in the bibliography.
function citationLabel(raw) {
  let missing = false;
  const parts = [];
  for (const segment of raw.split(";")) {
    const s = segment.trim();
    const m = s.match(/(^|[\s-])(-?)@([^\s,;]+)/);
    if (!m) continue;
    const at = s.indexOf(`${m[2]}@${m[3]}`);
    const prefix = s.slice(0, at).trim();
    const suppressAuthor = m[2] === "-";
    const key = m[3];
    const specifier = citationSpecifier(s.slice(at + m[2].length + 1 + key.length));
    const ref = bibliographyEntry(key);
    let who;
    if (!ref) {
      missing = true;
      who = `@${key}`;
    } else {
      const names = (ref.author || ref.editor || []).map((a) => a.family || a.literal || "");
      const name =
        names.length > 2 ? `${names[0]} et al.` : names.length === 2 ? `${names[0]} & ${names[1]}` : names[0] || key;
      const year = ref.issued?.["date-parts"]?.[0]?.[0] ?? ref.issued?.literal ?? "n.d.";
      who = suppressAuthor ? String(year) : `${name}, ${year}`;
    }
    parts.push([prefix, who].filter(Boolean).join(" ") + (specifier ? `, ${specifier}` : ""));
  }
  return { text: parts.length ? `(${parts.join("; ")})` : `[${raw}]`, missing };
}

// Show the formatted label on every citation in the formatted view. (The
// citation elements are atoms, so ProseMirror ignores this text.)
function labelRichTextCitations(root) {
  for (const el of root.querySelectorAll(".citation-ref[data-raw]")) {
    const raw = el.getAttribute("data-raw") || "";
    const { text, missing } = citationLabel(raw);
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle("citation-missing", missing);
    el.title = `[${raw}]${missing ? " — not in the bibliography" : ""}\nClick to edit`;
  }
}

function relabelRichTextCitations() {
  const pane = activePane();
  const root = pane && isWysiwygActive(pane) ? getWysiwygRoot(pane) : null;
  if (root) labelRichTextCitations(root);
}

// A citation in the formatted view was clicked: edit its Pandoc text.
async function editRichTextCitation(el, raw) {
  const handle = activeRichHandle();
  if (!handle) return;
  const edited = await promptDialog("Citation (Pandoc syntax; empty to remove it):", `[${raw}]`);
  if (edited === null) return;
  const inner = edited.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  handle.setCitation(el, inner);
  handle.focus();
}

// A comment marker in the formatted view was clicked: open the same popup as
// the comment balloons next to the Markdown source.
function openRichTextComment(markerEl, value) {
  const inner = value.replace(/^<!--\s*/, "").replace(/\s*-->$/, "");
  const comment = findCommentLines(document.getElementById("editor").value).find(
    (c) => c.fullContent === inner || c.fullContent.trim() === inner.trim(),
  );
  if (comment) showCommentPopup(markerEl, comment.thread, comment.fullContent, comment.offset);
}

function onEditorInput() {
  if (!currentFilePath) return;
  // The app changed the text directly (a proofread suggestion, added tags, a
  // table, …) while the formatted view shows: show the change there too.
  if (!richTextInput) {
    const pane = activePane();
    if (pane && isWysiwygActive(pane)) syncWysiwygFromTextarea(pane);
  }
  isDirty = true;
  const cur = getActiveTab();
  if (cur) cur.edited = true;
  if (cur && !cur.isDirty) {
    cur.isDirty = true;
    renderTabBar();
  }

  clearTimeout(undoDebounceTimer);
  undoDebounceTimer = setTimeout(snapshotForUndo, 500);

  // Typing in the Markdown view (the formatted view has its own, on keyup).
  if (!richTextInput && !activeRichHandle()) updateAutocomplete();

  renderEditorCommentGutter();

  clearTimeout(statsDebounceTimer);
  statsDebounceTimer = setTimeout(() => {
    updateDocumentStats();
    if (activeSidebarTab === "outline") buildOutline();
    // Not while a field in the Links panel (a footnote's text) is being typed in.
    if (activeSidebarTab === "links" && !document.getElementById("links-list").contains(document.activeElement)) {
      buildLinksPanel();
    }
  }, 300);

  if (currentAutoSave) {
    clearTimeout(autoSaveDebounceTimer);
    autoSaveDebounceTimer = setTimeout(saveCurrentFile, 800);
  }
}

function isCursorInCode(value, pos) {
  if (/^(`{3,}|~{3,})/.test(value)) return true;
  let inCode = false;
  for (let i = 0; i < pos; i++) {
    if (value[i] === "`") inCode = !inCode;
  }
  return inCode;
}

// Zotero Better BibTeX "cite as you write": open the picker and hand the
// chosen citation (e.g. "[@key, p. 4]") to `insert`.
async function pickZoteroCitation(insert) {
  showStatus("Opening Zotero citation picker…");
  try {
    // Routed through the local server proxy (/api/zotero-cayw) instead of
    // fetching Zotero cross-origin, which Safari drops mid-request.
    const res = await apiFetch("/api/zotero-cayw?format=pandoc");
    const raw = (res.citation || "").trim();
    if (!raw) {
      showStatus("No citation selected");
      return;
    }
    insert(raw.startsWith("[") ? raw : `[${raw}]`);
    showStatus("Citation inserted");
  } catch {
    showStatus("Zotero not available — is Zotero running with Better BibTeX?", true);
  }
}

// ===== WRAP THE SELECTION: ^ ~ = and ⌘⇧X =====
//
// With text selected, typing ^ ~ or = formats it instead of replacing it:
// superscript ^…^, subscript ~…~, highlight ==…==; ⌘⇧X strikes it through
// (~~…~~). The same key again removes the formatting.

const WRAP_FORMATS = {
  "^": { marker: "^", mark: "sup", noSpaces: true },
  "~": { marker: "~", mark: "sub", noSpaces: true },
  "=": { marker: "==", mark: "highlight" },
  strike: { marker: "~~", mark: "strike_through" },
};

// Which format a keydown asks for, or null. ^ and ~ are dead (accent) keys
// on international keyboard layouts: then the key itself tells.
function wrapFormatForKey(e) {
  const isMeta = e.metaKey || e.ctrlKey;
  if (isMeta && e.shiftKey && !e.altKey && (e.key === "x" || e.key === "X")) return WRAP_FORMATS.strike;
  if (isMeta || e.altKey) return null;
  if (e.key in WRAP_FORMATS) return WRAP_FORMATS[e.key];
  if (e.key === "Dead" && e.shiftKey) {
    const ch = { Digit6: "^", Backquote: "~" }[e.code];
    return ch ? WRAP_FORMATS[ch] : null;
  }
  return null;
}

// Markdown view: wrap the selection in the format's markers, or unwrap it if
// it already is; the text stays selected.
function toggleWrapSelection(editor, { marker, noSpaces }) {
  const { selectionStart: start, selectionEnd: end, value } = editor;
  const selected = value.slice(start, end);
  const m = marker.length;
  // ~x~ must not be mistaken for (part of) ~~x~~, and vice versa.
  const isMarker = (at) =>
    value.slice(at, at + m) === marker &&
    (marker !== "~" || (value[at - 1] !== "~" && value[at + 1] !== "~"));
  snapshotForUndo();
  if (start >= m && isMarker(start - m) && isMarker(end)) {
    // Markers just outside the selection: remove them.
    editorReplace(editor, start - m, end + m, selected);
    editor.setSelectionRange(start - m, end - m);
    return;
  }
  if (selected.length > 2 * m && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(m, -m);
    editorReplace(editor, start, end, inner);
    editor.setSelectionRange(start, start + inner.length);
    return;
  }
  // Pandoc's ^…^ and ~…~ may not contain spaces: use non-breaking ones.
  const inner = noSpaces ? selected.replace(/ /g, "\u00a0") : selected;
  editorReplace(editor, start, end, marker + inner + marker);
  editor.setSelectionRange(start + m, start + m + inner.length);
}

// Shortcuts in the formatted view that Milkdown doesn't provide itself
// (⌘Z/⌘Y/⌘⇧Z, ⌘B and ⌘I are Milkdown's own), plus the [[ / # suggestions.
function onRichTextKeydown(e, pane) {
  const handle = getWysiwygHandle(pane);
  if (!handle) return;
  const isMeta = e.metaKey || e.ctrlKey;
  const consume = () => {
    e.preventDefault();
    e.stopPropagation(); // keep it from Milkdown
  };
  if (acActive && acTarget === "rich") {
    const escape = e.key === "Escape";
    if (handleAutocompleteKeydown(e)) {
      e.stopPropagation();
      // Esc: stay closed until the text before the cursor changes.
      if (escape) acDismissedAt = handle.textBeforeCursor();
      return;
    }
  }
  if (isMeta && !e.shiftKey && !e.altKey && ["1", "2", "3"].includes(e.key)) {
    consume();
    handle.setHeading(Number(e.key));
    return;
  }
  const format = wrapFormatForKey(e);
  if (format && handle.hasSelection()) {
    consume();
    handle.toggleMark(format.mark);
    return;
  }
  if (e.key === "@" && !isMeta && !e.altKey && handle.textBeforeCursor().endsWith("\\")) {
    consume();
    handle.deleteBeforeCursor(1);
    pickZoteroCitation((citation) => handle.insertMarkdown(citation, true));
  }
}

function onRichTextKeyup(e) {
  // A Pandoc citation typed by hand becomes a citation once its ] is typed.
  if (e.key === "]") {
    const handle = activeRichHandle();
    const m = handle?.textBeforeCursor().match(/\[([^[\]\ufffc]*)\]$/);
    if (m && /(^|[\s;-])@\w/.test(m[1])) {
      handle.deleteBeforeCursor(m[0].length);
      handle.insertMarkdown(m[0], true);
      return;
    }
  }
  // Keys the open suggestion list uses itself.
  if (acActive && ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key)) return;
  updateRichAutocomplete();
}

function onEditorKeydown(e) {
  const editor = document.getElementById("editor");
  const isMeta = e.metaKey || e.ctrlKey;

  // Autocomplete navigation takes priority over everything else.
  if (handleAutocompleteKeydown(e)) return;

  // ^ ~ = with a selection (and ⌘⇧X): format it rather than replace it.
  const format = wrapFormatForKey(e);
  if (format && editor.selectionStart !== editor.selectionEnd) {
    e.preventDefault();
    toggleWrapSelection(editor, format);
    return;
  }

  // Quotes: insert them ourselves so the app's smart-quotes setting is the sole
  // authority — this also prevents the macOS system-wide "Smart Quotes" text
  // substitution from sneaking curly quotes in when the setting is off (or
  // double-converting when it's on). We intercept only when the key truly
  // produces a quote: dead keys report e.key === "Dead", so accent input on
  // international layouts is unaffected.
  if (!isMeta && (e.key === "'" || e.key === '"')) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = editor.value;
    const smart = currentSmartQuotes && !isCursorInCode(value, start);
    const before = start > 0 ? value[start - 1] : "";
    // A backslash before the quote keeps it straight (drop the backslash).
    if (smart && before === "\\" && start === end) {
      e.preventDefault();
      editorReplace(editor, start - 1, end, e.key);
      return;
    }
    let ch = e.key; // straight by default — defeats the OS substitution
    if (smart) {
      // Opening quote after a space/bracket/quote or at the start; else closing
      // (this also gives the apostrophe ’ inside contractions like it's).
      const open = !before || /[\s(\[{'"‘“]/.test(before);
      ch = e.key === '"' ? (open ? "“" : "”") : open ? "‘" : "’";
    }
    e.preventDefault();
    editorReplace(editor, start, end, ch);
    return;
  }

  // Hyphens: insert a second consecutive hyphen ourselves so the macOS system
  // "Smart Dashes" substitution can't turn "--" into an em dash — that would
  // corrupt HTML comment markers (<!-- … -->). Always on, independent of the
  // smart-quotes setting.
  if (!isMeta && e.key === "-") {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    if (start === end && start > 0 && editor.value[start - 1] === "-") {
      e.preventDefault();
      editorReplace(editor, start, end, "-");
      return;
    }
  }

  // Zotero Better BibTeX CAYW: \@ triggers citation picker
  if (e.key === "@" && !isMeta && !e.altKey) {
    const pos = editor.selectionStart;
    if (pos >= 1 && editor.value[pos - 1] === "\\" && !isCursorInCode(editor.value, pos - 1)) {
      e.preventDefault();
      const insertPos = pos - 1;
      editorReplace(editor, insertPos, pos, "");
      pickZoteroCitation((citation) => editorReplace(editor, insertPos, insertPos, citation));
      return;
    }
  }

  if (isMeta && !e.shiftKey && e.key === "z") {
    e.preventDefault();
    performUndo();
    return;
  }
  if (isMeta && (e.key === "y" || (e.shiftKey && e.key === "z"))) {
    e.preventDefault();
    performRedo();
    return;
  }
  if (isMeta && e.key === "b") {
    e.preventDefault();
    snapshotForUndo();
    wrapSelection("**", "**");
    return;
  }
  if (isMeta && e.key === "i") {
    e.preventDefault();
    snapshotForUndo();
    wrapSelection("_", "_");
    return;
  }
  if (isMeta && e.key === "1") {
    e.preventDefault();
    snapshotForUndo();
    prefixLine("# ");
    return;
  }
  if (isMeta && e.key === "2") {
    e.preventDefault();
    snapshotForUndo();
    prefixLine("## ");
    return;
  }
  if (isMeta && e.key === "3") {
    e.preventDefault();
    snapshotForUndo();
    prefixLine("### ");
    return;
  }
}

function editorReplace(editor, start, end, text) {
  // Hidden behind the formatted view, the textarea can't take focus, so
  // typing into it (execCommand) would land elsewhere: change the text
  // directly; the input event shows the change in the formatted view.
  if (editor.offsetParent === null) {
    editor.value = editor.value.slice(0, start) + text + editor.value.slice(end);
    editor.setSelectionRange(start + text.length, start + text.length);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  editor.focus();
  editor.setSelectionRange(start, end);
  document.execCommand("insertText", false, text);
}

// ---- Pasting: HTML (web pages, Word, Google Docs) becomes Markdown ----
//
// See paste.js for what is converted and when the plain text is kept.
// "Paste and Match Style" (⌥⇧⌘V; ⇧⌘V in Chrome) pastes the plain text
// unchanged. The paste event doesn't say which keys started it, so the
// keydown just before it is remembered.
let rawPasteUntil = 0;

function onEditorPasteKeydown(e) {
  if (e.metaKey && e.shiftKey && (e.key === "v" || e.key === "V" || e.code === "KeyV")) {
    rawPasteUntil = Date.now() + 1000;
  }
}

// Inside a ``` / ~~~ fenced code block, text is code: never convert it.
function insideCodeFence(text, pos) {
  const fences = text.slice(0, pos).match(/^ {0,3}(```|~~~)/gm);
  return !!fences && fences.length % 2 === 1;
}

function onEditorPaste(e) {
  const editor = e.currentTarget;
  if (Date.now() < rawPasteUntil) {
    rawPasteUntil = 0;
    return;
  }
  const data = e.clipboardData;
  if (!data || !currentFilePath) return;
  if (insideCodeFence(editor.value, editor.selectionStart)) return;

  let md;
  try {
    md = clipboardToMarkdown(data.getData("text/html"), data.getData("text/plain"), [...data.types]);
  } catch (err) {
    console.warn("Paste conversion failed; pasting plain text", err);
    return;
  }
  if (md === null) return;
  e.preventDefault();

  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const before = editor.value.slice(0, start);
  const after = editor.value.slice(end);
  // Several blocks, or one that must start a line (heading, list, quote,
  // table, code, rule): give it lines of its own.
  const isBlock = md.includes("\n\n") || /^(#{1,6} |[-+*] |\d+[.)] |> |\||```|---$)/.test(md);
  let insert = md;
  if (isBlock) {
    if (before && !before.endsWith("\n\n")) insert = (before.endsWith("\n") ? "\n" : "\n\n") + insert;
    if (after && !after.startsWith("\n\n")) insert += after.startsWith("\n") ? "\n" : "\n\n";
  }

  // Set the value directly rather than via execCommand("insertText"), which
  // macOS Smart Dashes would apply to "---" rules and table separators.
  snapshotForUndo();
  editor.value = before + insert + after;
  const caret = before.length + insert.length;
  editor.setSelectionRange(caret, caret);
  onEditorInput();
  showStatus("Pasted as Markdown (⌥⇧⌘V pastes plain text)");
}

// ---- Where a file dragged over the Markdown view lands ----

// A textarea can't tell which character is at a point, or where a character is
// on screen. So during a drag a copy of its text, invisible, lies exactly over
// it, with the same layout and scroll position; that copy can tell.
let dropMirror = null;

const DROP_MIRROR_STYLES = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontKerning",
  "fontFeatureSettings",
  "fontVariantLigatures",
  "textRendering",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
];

function syncDropMirror(editor) {
  if (!dropMirror) {
    dropMirror = document.createElement("div");
    dropMirror.className = "editor-drop-mirror";
    dropMirror.appendChild(document.createTextNode(""));
    document.body.appendChild(dropMirror);
  }
  const style = getComputedStyle(editor);
  const box = editor.getBoundingClientRect();
  DROP_MIRROR_STYLES.forEach((p) => (dropMirror.style[p] = style[p]));
  dropMirror.style.left = box.left + editor.clientLeft + "px";
  dropMirror.style.top = box.top + editor.clientTop + "px";
  dropMirror.style.width = editor.clientWidth + "px";
  dropMirror.style.height = editor.clientHeight + "px";
  // The extra character gives a last empty line a height, as in the textarea.
  const text = editor.value + "\u200b";
  if (dropMirror.firstChild.data !== text) dropMirror.firstChild.data = text;
  dropMirror.scrollTop = editor.scrollTop;
}

function removeDropMirror() {
  dropMirror?.remove();
  dropMirror = null;
}

// The character offset in the textarea at a screen point.
function textareaOffsetAt(editor, x, y) {
  syncDropMirror(editor);
  const text = dropMirror.firstChild;
  const range = document.caretRangeFromPoint?.(x, y);
  const caret = range
    ? { node: range.startContainer, offset: range.startOffset }
    : (() => {
        const p = document.caretPositionFromPoint?.(x, y);
        return p ? { node: p.offsetNode, offset: p.offset } : null;
      })();
  if (caret?.node !== text) return editor.value.length;
  return Math.min(caret.offset, editor.value.length);
}

// The screen rectangle of a text range in the textarea, once the mirror is in
// sync. An empty range may have none (at the start of a line): then use the
// character after it.
function textareaRangeRect(start, end) {
  const text = dropMirror.firstChild;
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  const rect = range.getBoundingClientRect();
  if (rect.height > 0 || start < end) return rect;
  range.setEnd(text, Math.min(start + 1, text.length));
  return range.getBoundingClientRect();
}

// Where a file dragged to a screen point lands in the textarea: { pos, rect },
// as the formatted view's dropTarget. A block goes before or after the block
// there (whichever half the point is in), never before the front matter.
function markdownDropTarget(editor, x, y, block) {
  const offset = textareaOffsetAt(editor, x, y);
  if (!block) {
    const rect = textareaRangeRect(offset, offset);
    return { pos: offset, rect: { left: rect.left, top: rect.top, bottom: rect.bottom } };
  }
  const bodyStart = splitFrontMatter(editor.value).frontMatter.length;
  const blocks = splitBlocks(editor.value.slice(bodyStart));
  const style = getComputedStyle(editor);
  const box = editor.getBoundingClientRect();
  const line = (top) => ({
    left: box.left + parseFloat(style.paddingLeft),
    right: box.right - parseFloat(style.paddingRight),
    top,
    bottom: top,
  });
  if (!blocks.length) return { pos: bodyStart, rect: line(textareaRangeRect(bodyStart, bodyStart).top) };

  const rectOf = (b) => textareaRangeRect(bodyStart + b.start, bodyStart + b.end);
  let index = blocks.findIndex((b) => offset - bodyStart <= b.end);
  if (index < 0) index = blocks.length - 1;
  const rect = rectOf(blocks[index]);
  const after = y > (rect.top + rect.bottom) / 2;
  const neighbour = blocks[index + (after ? 1 : -1)];
  const edge = after ? rect.bottom : rect.top;
  const other = neighbour && rectOf(neighbour)[after ? "top" : "bottom"];
  return {
    pos: bodyStart + (after ? blocks[index].end : blocks[index].start),
    rect: line(other === undefined ? edge : (edge + other) / 2),
  };
}

// The text to insert at `pos` to make `snippet` a block of its own: with the
// blank lines around it that aren't there yet.
function blockInsertText(value, pos, snippet) {
  const before = value.slice(0, pos);
  const after = value.slice(pos);
  const newlinesBefore = before.match(/\n*$/)[0].length;
  const newlinesAfter = after.match(/^\n*/)[0].length;
  const lead = before ? "\n".repeat(Math.max(0, 2 - newlinesBefore)) : "";
  const trail = newlinesAfter === after.length ? "" : "\n".repeat(Math.max(0, 2 - newlinesAfter));
  return lead + snippet + trail;
}

// ===== LINKS (⌘K) =====

// The identifier Pandoc gives a heading (its auto_identifiers rules): used as
// the target of [text](#identifier) links.
function pandocIdentifier(text) {
  const id = stripMarkdown(text.replace(/\^\[[^\]]*\]|\[\^[^\]]*\]|\[@[^\]]*\]/g, ""))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/^[^\p{L}]+/u, "");
  return id || "section";
}

// The note's headings: [{ text, id, line }], with Pandoc's identifiers
// (an explicit {#id} wins; a repeated heading gets -1, -2, …).
function documentHeadings(markdown) {
  const headings = [];
  const used = new Map();
  let fence = null;
  markdown.split("\n").forEach((line, i) => {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (f) fence = fence ? (f[1][0] === fence[0] ? null : fence) : f[1];
    if (fence || f) return;
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!m) return;
    const attr = parseHeadingAttrs(m[1]);
    let id = attr.id || pandocIdentifier(attr.text);
    if (!attr.id) {
      const n = used.get(id) || 0;
      used.set(id, n + 1);
      if (n) id = `${id}-${n}`;
    }
    headings.push({ text: stripMarkdown(attr.text), id, line: i });
  });
  return headings;
}

// Open a link: #heading scrolls to that heading of this note; anything else
// goes to the browser or the app it belongs to (zotero://, …).
function openLink(href) {
  if (href.startsWith("#")) {
    const id = decodeURIComponent(href.slice(1));
    const heading = documentHeadings(getEditorContent()).find((h) => h.id === id);
    if (heading) scrollEditorToLine(heading.line);
    else showStatus(`No heading "${id}" in this note`, true);
    return;
  }
  openExternalUrl(href);
}

// The link dialog: text and target; resolves to { text, target } or null.
function linkDialog({ text, target, headings }) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "prompt-dialog link-dialog";
    const listId = "link-dialog-targets";
    dlg.innerHTML = `
      <p>Insert link</p>
      <label class="settings-label">Text</label>
      <input type="text" class="settings-input link-text" autocomplete="off" spellcheck="false">
      <label class="settings-label" style="margin-top: 8px">Link to</label>
      <input type="text" class="settings-input link-target" list="${listId}" autocomplete="off" spellcheck="false"
        placeholder="A heading of this note, or https://…, zotero://…">
      <datalist id="${listId}"></datalist>
      <p class="settings-hint">Choose a heading of this note from the list, or enter a web or app address.</p>
      <div class="prompt-dialog-buttons"><button class="cancel" title="Cancel (Esc)">Cancel</button><button class="primary" title="Insert (Enter)">Insert</button></div>`;
    const textInput = dlg.querySelector(".link-text");
    const targetInput = dlg.querySelector(".link-target");
    const list = dlg.querySelector("datalist");
    for (const h of headings) {
      const opt = document.createElement("option");
      opt.value = `#${h.id}`;
      opt.textContent = h.text;
      list.appendChild(opt);
    }
    textInput.value = text;
    targetInput.value = target;
    document.body.appendChild(dlg);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve(value);
    };
    const ok = () => finish({ text: textInput.value.trim(), target: targetInput.value.trim() });
    dlg.querySelector(".primary").addEventListener("click", ok);
    dlg.querySelector(".cancel").addEventListener("click", () => finish(null));
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    dlg.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        ok();
      }
    });
    dlg.showModal();
    (text ? targetInput : textInput).focus();
  });
}

// ⌘K: insert a link to a heading of this note or to an address, around the
// selected text; an existing [text](target) that is selected is edited.
async function insertLink() {
  if (!currentFilePath) {
    showStatus("Open a document to insert a link", true);
    return;
  }
  const editor = document.getElementById("editor");
  const handle = activeRichHandle();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const selected = handle ? handle.selectedText() : editor.value.slice(start, end);
  let text = selected.trim();
  let target = "";
  const existing = !handle && selected.match(/^\[([^\]]*)\]\((.*)\)$/s);
  if (existing) {
    text = existing[1];
    target = existing[2].replace(/^<(.*)>$/, "$1");
  } else if (/^([a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)\S+$/i.test(text)) {
    target = text; // a selected address becomes the target
    text = "";
  }
  const headings = documentHeadings(getEditorContent());
  const result = await linkDialog({ text, target, headings });
  if (!result || !result.target) return;

  // A heading by its title, an address without its https://, or as given.
  let dest = result.target;
  const byTitle = headings.find((h) => h.text.toLowerCase() === dest.toLowerCase());
  if (byTitle) dest = `#${byTitle.id}`;
  else if (/^www\.|^[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(dest)) dest = `https://${dest}`;
  const heading = dest.startsWith("#") ? headings.find((h) => `#${h.id}` === dest) : null;
  const label = (result.text || heading?.text || dest).replace(/([[\]])/g, "\\$1");
  const markdown = `[${label}](${/[\s()]/.test(dest) ? `<${dest}>` : dest})`;

  if (handle) {
    handle.insertMarkdown(markdown, true);
    handle.focus();
  } else {
    snapshotForUndo();
    editorReplace(editor, start, end, markdown);
  }
}

// ===== FOOTNOTES (⌘⇧N) =====

// Insert a reference footnote [^code] (a code of 4 random characters, unique
// in the note) at the cursor, with its definition under the paragraph. In
// the Markdown view the cursor moves to the definition to type the note; in
// the formatted view the note is typed in the Links panel.
function insertFootnote() {
  if (!currentFilePath) {
    showStatus("Open a document to insert a footnote", true);
    return;
  }
  const editor = document.getElementById("editor");
  const id = uniqueFootnoteId(getEditorContent());
  const handle = activeRichHandle();
  if (handle) {
    handle.insertFootnote(id, "");
    flushRichText(); // adds the definition to the Markdown
    const pane = activePane();
    const num = getWysiwygFootnotes(pane).findIndex((f) => f.id === id) + 1;
    if (activeSidebarTab !== "links") switchSidebarTab("links");
    buildLinksPanel(num);
    return;
  }
  const pos = editor.selectionEnd;
  // Pandoc has no footnotes inside footnotes.
  if (findDefinitions(editor.value).some((d) => d.start <= pos && pos <= d.end)) {
    showStatus("A footnote can't contain a footnote: put the cursor in the text", true);
    return;
  }
  snapshotForUndo();
  const withRef = `${editor.value.slice(0, pos)}[^${id}]${editor.value.slice(pos)}`;
  const { text, cursor } = addFootnoteDefinition(withRef, id, "");
  editor.value = `${text.slice(0, cursor)} ${text.slice(cursor)}`;
  editor.focus();
  editor.setSelectionRange(cursor + 1, cursor + 1);
  // Scroll the definition into view.
  editor.blur();
  editor.focus();
  onEditorInput();
}

// ===== QUIT: OFFER TO SAVE UNSAVED DOCUMENTS =====
//
// The desktop app asks window.humdRequestQuit() before quitting (red button
// or ⌘Q; see server/desktop.py). With unsaved documents the user chooses:
// Save All, Don't Save, or Cancel. In a browser tab the browser's own
// "leave page?" warning is used instead.

let quitDialogOpen = false;

// Open documents (in any tab) with changes that aren't saved yet.
function unsavedTabs() {
  flushRichText(); // edits still waiting in the formatted view
  return tabs.filter(
    (t) => !t.isGraph && !t.isMedia && (t.id === activeTabId ? isDirty : t.isDirty),
  );
}

// Save the given documents; true if all of them are saved now.
async function saveAllTabs(list) {
  for (const t of list) {
    if (t.id === activeTabId) {
      await saveCurrentFile();
      continue;
    }
    try {
      await apiPost("/api/write-file", { path: t.path, content: t.content });
      t.isDirty = false;
    } catch (err) {
      showStatus(`Couldn't save ${t.path.split("/").pop()}: ${apiErrorMessage(err)}`, true);
    }
  }
  renderTabBar();
  return unsavedTabs().length === 0;
}

// "Save All" | "Don't Save" | "Cancel" for the unsaved documents.
function quitDialog(list) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "prompt-dialog quit-dialog";
    const names = list.map((t) => t.path.split("/").pop());
    const intro = document.createElement("p");
    intro.textContent =
      names.length === 1
        ? `Do you want to save the changes to “${names[0]}” before quitting?`
        : `${names.length} documents have unsaved changes. Do you want to save them before quitting?`;
    dlg.appendChild(intro);
    if (names.length > 1) {
      const ul = document.createElement("ul");
      ul.className = "quit-dialog-files";
      for (const n of names) {
        const li = document.createElement("li");
        li.textContent = n;
        ul.appendChild(li);
      }
      dlg.appendChild(ul);
    }
    const hint = document.createElement("p");
    hint.className = "settings-hint";
    hint.textContent = "Your changes will be lost if you don't save them.";
    dlg.appendChild(hint);
    const row = document.createElement("div");
    row.className = "prompt-dialog-buttons";
    const discard = document.createElement("button");
    discard.textContent = "Don't Save";
    discard.className = "quit-discard";
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    cancel.title = "Cancel (Esc)";
    const save = document.createElement("button");
    save.className = "primary";
    save.textContent = names.length === 1 ? "Save" : "Save All";
    row.append(discard, cancel, save);
    dlg.appendChild(row);
    document.body.appendChild(dlg);
    let settled = false;
    const finish = (choice) => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve(choice);
    };
    save.addEventListener("click", () => finish("save"));
    discard.addEventListener("click", () => finish("discard"));
    cancel.addEventListener("click", () => finish("cancel"));
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish("cancel");
    });
    dlg.showModal();
    save.focus();
  });
}

window.humdRequestQuit = async function () {
  window.pywebview?.api?.quit_request_seen?.();
  if (quitDialogOpen) return; // already asking
  const unsaved = unsavedTabs();
  if (unsaved.length > 0) {
    quitDialogOpen = true;
    let choice;
    try {
      choice = await quitDialog(unsaved);
    } finally {
      quitDialogOpen = false;
    }
    if (choice === "cancel") return;
    if (choice === "save" && !(await saveAllTabs(unsaved))) {
      showStatus("Not quitting: not everything could be saved", true);
      return;
    }
    if (choice === "discard") {
      // Don't let anything save them on the way out.
      unsaved.forEach((t) => (t.isDirty = false));
      isDirty = false;
      clearTimeout(autoSaveDebounceTimer);
    }
  }
  await saveUiState();
  window.pywebview?.api?.confirm_quit?.();
};

// Browser tab: the browser's own warning when unsaved changes would be lost.
window.addEventListener("beforeunload", (e) => {
  if (window.pywebview || unsavedTabs().length === 0) return;
  e.preventDefault();
  e.returnValue = "";
});

// ===== TABLE GENERATOR (⌘⇧T) =====

let tableInsertPos = 0; // editor caret captured when the dialog opened

function openTableDialog() {
  if (!currentFilePath) {
    showStatus("Open a document to insert a table", true);
    return;
  }
  tableInsertPos = document.getElementById("editor").selectionStart;
  renderTableAlignControls();
  document.getElementById("table-dialog").showModal();
}

function closeTableDialog() {
  document.getElementById("table-dialog").close();
}

// One alignment <select> per column (Left/Center/Right), rebuilt whenever the
// column count changes. Existing choices are preserved where possible.
function renderTableAlignControls() {
  const cols = Math.max(
    1,
    Math.min(20, parseInt(document.getElementById("table-cols").value, 10) || 1),
  );
  const row = document.getElementById("table-align-row");
  const prev = Array.from(row.querySelectorAll("select")).map((s) => s.value);
  row.innerHTML = "";
  for (let c = 0; c < cols; c++) {
    const wrap = document.createElement("label");
    wrap.className = "table-align-item";
    wrap.textContent = `Col ${c + 1}`;
    const sel = document.createElement("select");
    sel.className = "settings-input";
    for (const [val, label] of [
      ["left", "Left"],
      ["center", "Center"],
      ["right", "Right"],
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      sel.appendChild(opt);
    }
    sel.value = prev[c] || "left";
    wrap.appendChild(sel);
    row.appendChild(wrap);
  }
}

function insertTableFromDialog() {
  const rows = Math.max(
    1,
    Math.min(50, parseInt(document.getElementById("table-rows").value, 10) || 1),
  );
  const aligns = Array.from(
    document.getElementById("table-align-row").querySelectorAll("select"),
  ).map((s) => s.value);
  const md = buildTableMarkdown(rows, aligns);

  const handle = activeRichHandle();
  if (handle) {
    closeTableDialog();
    handle.insertMarkdown(md);
    handle.focus();
    return;
  }

  const editor = document.getElementById("editor");
  const value = editor.value;
  const before = value.slice(0, tableInsertPos);
  const after = value.slice(tableInsertPos);
  // A Markdown table must be separated from surrounding text by a blank line
  // (required by Pandoc's pipe_tables), so pad to a blank line on each side.
  let lead = "";
  if (before.length && !before.endsWith("\n\n")) lead = before.endsWith("\n") ? "\n" : "\n\n";
  let trail = "\n";
  if (after.length && !after.startsWith("\n")) trail = "\n\n";
  const insert = lead + md + trail;

  closeTableDialog();
  // Set the value directly rather than via execCommand("insertText"): the
  // latter is subject to the macOS Smart Dashes substitution, which mangles the
  // "---" separators into en/em dashes and breaks the table.
  snapshotForUndo();
  editor.value = before + insert + after;
  const caret = before.length + insert.length;
  editor.focus();
  editor.setSelectionRange(caret, caret);
  onEditorInput();
}

// Build a GFM table: a header row, an alignment separator, and `rows-1` empty
// body rows (rows counts the header). Alignment: left `:--`, center `:-:`, right `--:`.
function buildTableMarkdown(rows, aligns) {
  const cols = aligns.length;
  const header = aligns.map((_, c) => `Column ${c + 1}`);
  const sep = aligns.map((a) => (a === "center" ? ":---:" : a === "right" ? "---:" : ":---"));
  const emptyCells = Array(cols).fill("   ");
  const lines = [`| ${header.join(" | ")} |`, `| ${sep.join(" | ")} |`];
  for (let r = 1; r < rows; r++) lines.push(`| ${emptyCells.join(" | ")} |`);
  return lines.join("\n");
}

// ===== AUTOCOMPLETE ([[wikilinks]] and #tags) =====

function getAutocompletePopup() {
  let el = document.getElementById("autocomplete-popup");
  if (!el) {
    el = document.createElement("ul");
    el.id = "autocomplete-popup";
    el.style.display = "none";
    document.body.appendChild(el);
  }
  return el;
}

// Pixel position of a caret offset within the textarea, via a hidden mirror div.
function getCaretCoords(textarea, pos) {
  const div = document.createElement("div");
  const style = getComputedStyle(textarea);
  const props = [
    "boxSizing",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "letterSpacing",
    "tabSize",
  ];
  props.forEach((p) => (div.style[p] = style[p]));
  div.style.position = "absolute";
  div.style.visibility = "hidden";
  div.style.whiteSpace = "pre-wrap";
  div.style.wordWrap = "break-word";
  div.style.overflow = "hidden";
  div.style.width = textarea.clientWidth + "px";
  div.textContent = textarea.value.substring(0, pos);
  const span = document.createElement("span");
  span.textContent = textarea.value.substring(pos) || ".";
  div.appendChild(span);
  document.body.appendChild(div);
  const coords = {
    left: span.offsetLeft,
    top: span.offsetTop,
    height: parseInt(style.lineHeight, 10) || parseInt(style.fontSize, 10) || 16,
  };
  document.body.removeChild(div);
  return coords;
}

function closeAutocomplete() {
  if (!acActive) return;
  acActive = false;
  acItems = [];
  getAutocompletePopup().style.display = "none";
}

// ===== EDITOR ACTIONS MENU =====
// Dropdown of selection-based AI/editing actions, opened from the toolbar's
// "Text actions" button. (Originally this was a right-click context menu, but
// right-clicking a selection — at least via Ctrl-click — collapses it before
// the menu can act on it; a toolbar button doesn't touch the textarea's
// selection at all, so it doesn't have that problem.)

function getEditorActionsMenu() {
  let el = document.getElementById("editor-actions-menu");
  if (!el) {
    el = document.createElement("ul");
    el.id = "editor-actions-menu";
    el.style.display = "none";
    document.body.appendChild(el);
  }
  return el;
}

function showEditorActionsMenu(x, y) {
  hideEditorActionsMenu();
  const menu = getEditorActionsMenu();
  menu.innerHTML = "";

  const entries = [
    { label: "Translate", shortcut: "⌘⇧L", action: runTranslate },
    { label: "Proofread", shortcut: "⌘⇧P", action: runProofread },
    { label: "Suggest Tags", shortcut: "⌘⇧G", action: runSuggestTags },
    { label: "Find in Zotero", action: runZotSeek },
    { label: "Insert Comment", shortcut: "⌘⇧M", action: insertComment },
    null,
    { label: "Change Case", action: toggleSelectionCase },
    { label: "Prepend Lines…", action: prependSelectedLines },
    { label: "Append Lines…", action: appendSelectedLines },
    null,
    { label: "Find All Occurrences", action: findSelectionOccurrences },
  ];

  entries.forEach((entry) => {
    if (!entry) {
      const sep = document.createElement("li");
      sep.className = "eam-separator";
      menu.appendChild(sep);
      return;
    }
    const li = document.createElement("li");
    li.className = "eam-item";
    li.textContent = entry.label;
    if (entry.shortcut) {
      const shortcut = document.createElement("span");
      shortcut.className = "eam-shortcut";
      shortcut.textContent = entry.shortcut;
      li.appendChild(shortcut);
    }
    // mousedown (not click) so the action runs before the textarea blurs
    // and collapses the selection it needs to act on.
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      hideEditorActionsMenu();
      entry.action();
    });
    menu.appendChild(li);
  });

  menu.style.display = "block";
  menu.style.left = "0px";
  menu.style.top = "0px";
  let left = x;
  let top = y;
  if (left + menu.offsetWidth > window.innerWidth - 8) {
    left = window.innerWidth - menu.offsetWidth - 8;
  }
  if (top + menu.offsetHeight > window.innerHeight - 8) {
    top = window.innerHeight - menu.offsetHeight - 8;
  }
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;

  setTimeout(() => {
    document.addEventListener("mousedown", onEditorActionsMenuDismiss);
    document.addEventListener("keydown", onEditorActionsMenuKeydown);
  }, 0);
}

function hideEditorActionsMenu() {
  const menu = document.getElementById("editor-actions-menu");
  if (menu) menu.style.display = "none";
  document.removeEventListener("mousedown", onEditorActionsMenuDismiss);
  document.removeEventListener("keydown", onEditorActionsMenuKeydown);
}

function onEditorActionsMenuDismiss(e) {
  const menu = document.getElementById("editor-actions-menu");
  if (menu && !menu.contains(e.target)) hideEditorActionsMenu();
}

function onEditorActionsMenuKeydown(e) {
  if (e.key === "Escape") hideEditorActionsMenu();
}

// ===== COMMENTS =====

// Two-digit zero-pad.
function pad2(n) {
  return String(n).padStart(2, "0");
}

// Local timestamp "YYYY-MM-DD HH:MM" for signing comments.
function commentTimestamp(d = new Date()) {
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  );
}

// Parse comment JSON from HTML comment content, returning array of {creator, timestamp, comment}.
function parseCommentThread(content) {
  try {
    const trimmed = content.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      return JSON.parse(trimmed);
    }
  } catch (e) {
    // Fall back to old format if JSON parsing fails
  }
  // Fallback for old format "nickname YYYY-MM-DD HH:MM: text"
  const dm = content.match(/^(.*?)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}):\s*(.*)/s);
  if (dm) {
    return [{ creator: dm[1].trim(), timestamp: dm[2], comment: dm[3] }];
  }
  return [{ creator: "Comment", timestamp: "", comment: content }];
}

// Locate every HTML comment, the character offset where its marker begins
// (used to align the balloon to the correct visual row, even on wrapped lines),
// the creator of the first comment, and the full thread. Returns { offset, nick, thread, fullContent }.
function findCommentLines(text) {
  const out = [];
  const re = /<!--([\s\S]*?)-->/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const content = m[1].trim();
    const thread = parseCommentThread(content);
    const nick = (thread && thread[0] ? thread[0].creator : "Comment") || "Comment";
    out.push({ offset: m.index, nick, thread, fullContent: content });
  }
  return out;
}

let commentGutterRaf = null;
function scheduleCommentGutterRender() {
  if (commentGutterRaf) return;
  commentGutterRaf = requestAnimationFrame(() => {
    commentGutterRaf = null;
    renderEditorCommentGutter();
  });
}

// Draw a balloon in the editor's right margin for each line holding a comment,
// aligned via the same hidden-mirror measurement used for the caret. Balloons
// scrolled out of the textarea's viewport are skipped.
function renderEditorCommentGutter() {
  const gutter = document.getElementById("editor-comment-gutter");
  if (!gutter) return;
  gutter.innerHTML = "";
  if (!currentFilePath) return;
  const editor = document.getElementById("editor");
  const comments = findCommentLines(editor.value);
  if (comments.length === 0) return;
  const viewTop = editor.offsetTop;
  const viewHeight = editor.clientHeight;
  const scrollTop = editor.scrollTop;
  for (const c of comments) {
    const y = getCaretCoords(editor, c.offset).top - scrollTop;
    if (y < 0 || y > viewHeight) continue; // off-screen
    const b = document.createElement("div");
    b.className = "editor-comment-balloon";
    b.innerHTML = COMMENT_BALLOON_SVG;
    b.title = c.nick;
    b.style.top = `${viewTop + y}px`;
    b.addEventListener("click", () => showCommentPopup(b, c.thread, c.fullContent, c.offset));
    gutter.appendChild(b);
  }
}

// Show a popup displaying a comment thread and allowing replies
function showCommentPopup(balloonElement, thread, fullContent, commentOffset) {
  const editor = document.getElementById("editor");
  const rect = balloonElement.getBoundingClientRect();

  // Create popup container
  const popup = document.createElement("div");
  popup.className = "comment-popup";
  popup.style.position = "fixed";
  popup.style.zIndex = "1000";
  popup.style.backgroundColor = "var(--bg-primary)";
  popup.style.border = "1px solid var(--border)";
  popup.style.borderRadius = "6px";
  popup.style.padding = "12px";
  popup.style.maxWidth = "400px";
  popup.style.maxHeight = "400px";
  popup.style.display = "flex";
  popup.style.flexDirection = "column";
  popup.style.boxShadow = "0 4px 12px rgba(0,0,0,0.15)";

  // Thread display
  const threadEl = document.createElement("div");
  threadEl.style.flex = "1";
  threadEl.style.minHeight = "0";
  threadEl.style.overflowY = "auto";
  threadEl.style.marginBottom = "8px";

  thread.forEach((comment, idx) => {
    const item = document.createElement("div");
    item.style.marginBottom = "8px";
    item.style.paddingBottom = "8px";
    item.style.borderBottom = idx < thread.length - 1 ? "1px solid var(--border)" : "none";

    const header = document.createElement("div");
    header.style.fontSize = "12px";
    header.style.fontWeight = "600";
    header.style.color = "var(--text-primary)";
    header.textContent = `${comment.creator} — ${comment.timestamp}`;
    item.appendChild(header);

    const body = document.createElement("div");
    body.style.fontSize = "12px";
    body.style.color = "var(--text-secondary)";
    body.style.marginTop = "4px";
    body.textContent = comment.comment;
    item.appendChild(body);

    threadEl.appendChild(item);
  });

  popup.appendChild(threadEl);

  // Reply input
  const inputDiv = document.createElement("div");
  inputDiv.style.display = "flex";
  inputDiv.style.gap = "4px";

  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Add a reply...";
  input.style.flex = "1";
  input.style.fontSize = "12px";
  input.style.padding = "6px 8px";
  input.style.border = "1px solid var(--border)";
  input.style.borderRadius = "4px";
  input.style.backgroundColor = "var(--bg-secondary)";
  input.style.color = "var(--text-primary)";
  inputDiv.appendChild(input);

  const replyBtn = document.createElement("button");
  replyBtn.textContent = "Reply";
  replyBtn.style.padding = "6px 10px";
  replyBtn.style.fontSize = "11px";
  replyBtn.style.border = "1px solid var(--border)";
  replyBtn.style.borderRadius = "4px";
  replyBtn.style.backgroundColor = "var(--bg-secondary)";
  replyBtn.style.color = "var(--accent)";
  replyBtn.style.cursor = "pointer";
  replyBtn.style.fontWeight = "600";

  replyBtn.addEventListener("click", async () => {
    const reply = input.value.trim();
    if (!reply) return;

    const nick = currentUserNickname || (await ensureNickname());
    if (!nick) return;

    // Add reply to thread
    thread.push({ creator: nick, timestamp: commentTimestamp(), comment: reply });

    // Update the comment in the editor
    const commentRegex = /<!--([\s\S]*?)-->/g;
    let match;
    let targetStart = -1;
    let targetEnd = -1;

    while ((match = commentRegex.exec(editor.value)) !== null) {
      if (match.index === commentOffset) {
        targetStart = match.index;
        targetEnd = match.index + match[0].length;
        break;
      }
    }

    if (targetStart !== -1) {
      const newJson = `<!-- ${JSON.stringify(thread)} -->`;
      editor.value = editor.value.slice(0, targetStart) + newJson + editor.value.slice(targetEnd);
      onEditorInput();
    }

    // Close and reopen popup to show new reply
    popup.remove();
    input.value = "";
  });

  inputDiv.appendChild(replyBtn);
  popup.appendChild(inputDiv);

  document.body.appendChild(popup);

  // Position popup to stay in viewport
  let top = rect.top - popup.offsetHeight - 8;
  let left = rect.right + 8;

  if (top < 8) {
    top = rect.bottom + 8;
  }
  if (left + popup.offsetWidth > window.innerWidth - 8) {
    left = rect.left - popup.offsetWidth - 8;
  }

  popup.style.top = `${Math.max(8, top)}px`;
  popup.style.left = `${Math.max(8, Math.min(left, window.innerWidth - popup.offsetWidth - 8))}px`;

  // Close on outside click
  const closePopup = (e) => {
    if (!popup.contains(e.target) && !balloonElement.contains(e.target)) {
      popup.remove();
      document.removeEventListener("click", closePopup);
    }
  };

  setTimeout(() => {
    document.addEventListener("click", closePopup);
    input.focus();
  }, 0);
}

// Ensure a nickname is configured; prompt for and persist one if not.
async function ensureNickname() {
  if (currentUserNickname) return currentUserNickname;
  const entered = (await promptDialog("Enter a nickname to sign your comments:", "")) || "";
  const nick = entered.trim();
  if (!nick) return "";
  currentUserNickname = nick;
  try {
    await apiPost("/api/settings", { userNickname: nick });
  } catch (e) {
    console.warn("Failed to save nickname:", e);
  }
  return nick;
}

// Insert an HTML comment at the cursor, signed with the nickname + timestamp, in JSON format.
// Any selected text is wrapped inside; otherwise the caret lands ready to type.
async function insertComment() {
  if (!currentFilePath) {
    showStatus("Open a file to add a comment", true);
    return;
  }
  const nick = await ensureNickname();
  if (!nick) return; // user cancelled the nickname prompt
  const handle = activeRichHandle();
  if (handle) {
    // As in the Markdown view, the selected text becomes the comment.
    const thread = [{ creator: nick, timestamp: commentTimestamp(), comment: handle.selectedText() }];
    handle.insertMarkdown(`<!-- ${JSON.stringify(thread)} -->`, true);
    handle.focus();
    showStatus("Comment inserted");
    return;
  }
  const editor = document.getElementById("editor");
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const selected = editor.value.slice(start, end);
  const thread = [{ creator: nick, timestamp: commentTimestamp(), comment: selected }];
  const commentJson = JSON.stringify(thread);
  const insertText = `<!-- ${commentJson} -->`;
  editor.value = editor.value.slice(0, start) + insertText + editor.value.slice(end);
  // Position caret after the comment for continued editing
  const caret = start + insertText.length;
  editor.focus();
  editor.setSelectionRange(caret, caret);
  onEditorInput();
  showStatus("Comment inserted");
}

// Minimal promise-based text prompt (window.prompt is unreliable in the
// packaged native window). Resolves to the entered string, or null on cancel.
function promptDialog(message, defaultValue = "") {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "prompt-dialog";
    const label = document.createElement("p");
    label.textContent = message;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "settings-input";
    input.value = defaultValue;
    const row = document.createElement("div");
    row.className = "prompt-dialog-buttons";
    const ok = document.createElement("button");
    ok.className = "primary";
    ok.textContent = "OK";
    ok.title = "OK (Enter)";
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    cancel.title = "Cancel (Esc)";
    row.append(cancel, ok);
    dlg.append(label, input, row);
    document.body.appendChild(dlg);

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve(value);
    };
    ok.addEventListener("click", () => finish(input.value));
    cancel.addEventListener("click", () => finish(null));
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finish(input.value);
      }
    });
    dlg.showModal();
    input.focus();
    input.select();
  });
}

// Inspect the text before the caret and (re)build the completion list.
function updateAutocomplete() {
  const editor = document.getElementById("editor");
  if (editor.selectionStart !== editor.selectionEnd) {
    closeAutocomplete();
    return;
  }
  const pos = editor.selectionStart;
  const before = editor.value.slice(0, pos);

  const trigger = autocompleteTrigger(before);
  const type = trigger ? trigger.type : null;
  const query = trigger ? trigger.query : "";

  if (type === null) {
    closeAutocomplete();
    return;
  }
  const items = autocompleteItems(type, query);
  if (items.length === 0) {
    closeAutocomplete();
    return;
  }

  acActive = true;
  acTarget = "source";
  acType = type;
  acStart = pos - query.length;
  acItems = items;
  acIndex = 0;
  renderAutocomplete();
}

// Detect `[[query` / `#query` before the cursor: { type, query } or null.
function autocompleteTrigger(before) {
  const wl = before.match(/\[\[([^\]\n|]*)$/);
  if (wl) return { type: "wikilink", query: wl[1] };
  const tg = before.match(/(?:^|[\s(>])#([A-Za-z][\w/-]*)?$/);
  if (tg) return { type: "tag", query: tg[1] || "" };
  return null;
}

// The same suggestions in the formatted view, from the text before its cursor.
function updateRichAutocomplete() {
  const handle = activeRichHandle();
  const before = handle ? handle.textBeforeCursor() : "";
  if (acDismissedAt !== null) {
    if (before === acDismissedAt) return;
    acDismissedAt = null;
  }
  const trigger = handle ? autocompleteTrigger(before) : null;
  const items = trigger ? autocompleteItems(trigger.type, trigger.query) : [];
  if (items.length === 0) {
    closeAutocomplete();
    return;
  }
  acActive = true;
  acTarget = "rich";
  acType = trigger.type;
  acQueryLen = trigger.query.length;
  acItems = items;
  acIndex = 0;
  renderAutocomplete();
}

// Note names or tags matching `query`, best first.
function autocompleteItems(type, query) {
  const q = query.toLowerCase();
  let items = [];
  if (type === "wikilink") {
    const names = [
      ...new Set(Object.values(noteIndexCache).map((p) => p.split("/").pop().replace(/\.md$/, ""))),
    ];
    items = names
      .filter((n) => n.toLowerCase().includes(q))
      .sort((a, b) => {
        const as = a.toLowerCase().startsWith(q) ? 0 : 1;
        const bs = b.toLowerCase().startsWith(q) ? 0 : 1;
        return as - bs || a.localeCompare(b);
      })
      .slice(0, 12)
      .map((n) => ({ label: n, insert: n }));
  } else {
    items = Object.values(tagIndexCache)
      .filter((e) => e.name.toLowerCase().includes(q))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 12)
      .map((e) => ({ label: `#${e.name}`, insert: e.name, count: e.count }));
  }
  return items;
}

function renderAutocomplete() {
  const popup = getAutocompletePopup();
  popup.innerHTML = "";
  acItems.forEach((item, i) => {
    const li = document.createElement("li");
    li.className = "ac-item" + (i === acIndex ? " active" : "");
    const label = document.createElement("span");
    label.className = "ac-label";
    label.textContent = item.label;
    li.appendChild(label);
    if (item.count !== undefined) {
      const c = document.createElement("span");
      c.className = "ac-count";
      c.textContent = item.count;
      li.appendChild(c);
    }
    // mousedown (not click) so it fires before the textarea blur closes us.
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      acIndex = i;
      acceptAutocomplete();
    });
    popup.appendChild(li);
  });

  popup.style.display = "block";
  const handle = acTarget === "rich" ? activeRichHandle() : null;
  if (handle) {
    const c = handle.cursorCoords();
    popup.style.left = Math.round(c.left) + "px";
    popup.style.top = Math.round(c.bottom + 2) + "px";
    return;
  }
  const editor = document.getElementById("editor");
  const coords = getCaretCoords(editor, acStart);
  const rect = editor.getBoundingClientRect();
  popup.style.left = Math.round(rect.left + coords.left - editor.scrollLeft) + "px";
  popup.style.top = Math.round(rect.top + coords.top - editor.scrollTop + coords.height + 2) + "px";
}

function moveAutocomplete(delta) {
  acIndex = (acIndex + delta + acItems.length) % acItems.length;
  renderAutocomplete();
}

function acceptAutocomplete() {
  const editor = document.getElementById("editor");
  const item = acItems[acIndex];
  if (!item) {
    closeAutocomplete();
    return;
  }
  const handle = acTarget === "rich" ? activeRichHandle() : null;
  if (handle) {
    if (acType === "wikilink") {
      handle.deleteBeforeCursor(acQueryLen + 2); // the typed "[[" + query
      handle.insertMarkdown(`[[${item.insert}]]`, true);
    } else {
      handle.deleteBeforeCursor(acQueryLen);
      handle.insertText(item.insert);
    }
    closeAutocomplete();
    return;
  }
  const after = editor.value.slice(editor.selectionStart);
  if (acType === "wikilink") {
    // Insert the name and a closing ]] unless one already follows the caret.
    const needsClose = !after.startsWith("]]");
    editorReplace(editor, acStart, editor.selectionStart, item.insert + (needsClose ? "]]" : ""));
    const caret = acStart + item.insert.length + (needsClose ? 2 : 0);
    editor.setSelectionRange(caret, caret);
  } else {
    editorReplace(editor, acStart, editor.selectionStart, item.insert);
  }
  closeAutocomplete();
  onEditorInput();
}

// Returns true if the keydown was consumed by the autocomplete UI.
function handleAutocompleteKeydown(e) {
  if (!acActive) return false;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    moveAutocomplete(1);
    return true;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    moveAutocomplete(-1);
    return true;
  }
  if (e.key === "Enter" || e.key === "Tab") {
    e.preventDefault();
    acceptAutocomplete();
    return true;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    closeAutocomplete();
    return true;
  }
  return false;
}

// ===== UNDO / REDO =====

function snapshotForUndo() {
  const editor = document.getElementById("editor");
  if (!editor || !currentFilePath) return;
  const snap = { value: editor.value, start: editor.selectionStart, end: editor.selectionEnd };
  if (undoStack.length > 0 && undoStack[undoStack.length - 1].value === snap.value) return;
  undoStack.push(snap);
  redoStack = [];
  if (undoStack.length > 200) undoStack.shift();
}

function performUndo() {
  const editor = document.getElementById("editor");
  if (!editor) return;
  const cur = editor.value;
  while (undoStack.length > 0 && undoStack[undoStack.length - 1].value === cur) undoStack.pop();
  if (undoStack.length === 0) return;
  redoStack.push({ value: cur, start: editor.selectionStart, end: editor.selectionEnd });
  applyUndoSnapshot(editor, undoStack.pop());
}

function performRedo() {
  const editor = document.getElementById("editor");
  if (!editor || redoStack.length === 0) return;
  undoStack.push({ value: editor.value, start: editor.selectionStart, end: editor.selectionEnd });
  applyUndoSnapshot(editor, redoStack.pop());
}

function applyUndoSnapshot(editor, snap) {
  editor.value = snap.value;
  editor.setSelectionRange(snap.start, snap.end);
  renderEditorCommentGutter();
  isDirty = true;
  const tab = getActiveTab();
  if (tab) {
    tab.content = snap.value;
    tab.edited = true;
    if (!tab.isDirty) {
      tab.isDirty = true;
      renderTabBar();
    }
  }
  clearTimeout(statsDebounceTimer);
  statsDebounceTimer = setTimeout(() => {
    updateDocumentStats();
    if (activeSidebarTab === "outline") buildOutline();
    // Not while a field in the Links panel (a footnote's text) is being typed in.
    if (activeSidebarTab === "links" && !document.getElementById("links-list").contains(document.activeElement)) {
      buildLinksPanel();
    }
  }, 100);
  if (currentAutoSave) {
    clearTimeout(autoSaveDebounceTimer);
    autoSaveDebounceTimer = setTimeout(saveCurrentFile, 800);
  }
}

function wrapSelection(before, after) {
  const editor = document.getElementById("editor");
  const start = editor.selectionStart,
    end = editor.selectionEnd;
  const selected = editor.value.substring(start, end);
  if (!selected) {
    editorReplace(editor, start, end, before + after);
    editor.setSelectionRange(start + before.length, start + before.length);
  } else {
    editorReplace(editor, start, end, before + selected + after);
    editor.setSelectionRange(start, start + before.length + selected.length);
  }
}

function prefixLine(prefix) {
  const editor = document.getElementById("editor");
  const start = editor.selectionStart;
  const lineStart = editor.value.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = editor.value.indexOf("\n", lineStart);
  const currentLine = editor.value.substring(
    lineStart,
    lineEnd === -1 ? editor.value.length : lineEnd,
  );
  const trimmed = currentLine.replace(/^#+\s/, "");
  editorReplace(editor, lineStart, lineStart + currentLine.length, prefix + trimmed);
}

// Toggle the case of the current selection: if it contains any lowercase
// letter, uppercase the whole thing; otherwise (all-caps or no letters at
// all) lowercase it. Running it twice in a row flips back and forth.
// Whether `pos` in `value` starts a new sentence: either the very start of
// the document, or preceded (after skipping whitespace and a closing
// quote/bracket) by sentence-ending punctuation.
function isSentenceStart(value, pos) {
  let i = pos;
  while (i > 0 && /\s/.test(value[i - 1])) i--;
  if (i === 0) return true;
  let j = i;
  while (j > 0 && /["')\]]/.test(value[j - 1])) j--;
  return j > 0 && /[.!?]/.test(value[j - 1]);
}

function toggleSelectionCase() {
  if (!selectSourceOfRichSelection()) return;
  const editor = document.getElementById("editor");
  const start = editor.selectionStart,
    end = editor.selectionEnd;
  const text = editor.value.slice(start, end);
  if (!text) return;
  let newText;
  if (/[a-z]/.test(text)) {
    newText = text.toUpperCase();
  } else {
    newText = text.toLowerCase();
    // Re-capitalize the first letter if the selection opens a sentence.
    if (isSentenceStart(editor.value, start)) {
      newText = newText.charAt(0).toUpperCase() + newText.slice(1);
    }
  }
  editorReplace(editor, start, end, newText);
  editor.setSelectionRange(start, start + newText.length);
}

// Grow a selection out to the start of its first line and the end of its
// last line, so a line-based edit (prepend/append) applies to every full
// line the selection touches, not just the exact characters selected.
function expandSelectionToLines(editor) {
  const value = editor.value;
  const start = value.lastIndexOf("\n", editor.selectionStart - 1) + 1;
  let end = value.indexOf("\n", editor.selectionEnd);
  if (end === -1) end = value.length;
  return { start, end, text: value.slice(start, end) };
}

async function prependSelectedLines() {
  if (!selectSourceOfRichSelection()) return;
  const editor = document.getElementById("editor");
  if (editor.selectionStart === editor.selectionEnd) return;
  const str = await promptDialog("Prepend each selected line with:");
  if (str === null) return;
  const { start, end, text } = expandSelectionToLines(editor);
  const result = text
    .split("\n")
    .map((l) => str + l)
    .join("\n");
  editorReplace(editor, start, end, result);
  editor.setSelectionRange(start, start + result.length);
}

async function appendSelectedLines() {
  if (!selectSourceOfRichSelection()) return;
  const editor = document.getElementById("editor");
  if (editor.selectionStart === editor.selectionEnd) return;
  const str = await promptDialog("Append each selected line with:");
  if (str === null) return;
  const { start, end, text } = expandSelectionToLines(editor);
  const result = text
    .split("\n")
    .map((l) => l + str)
    .join("\n");
  editorReplace(editor, start, end, result);
  editor.setSelectionRange(start, start + result.length);
}

// Prefill and run the editor's own Find with the current selection.
function findSelectionOccurrences() {
  const editor = document.getElementById("editor");
  const handle = activeRichHandle();
  // The formatted view searches the text as shown.
  const text = handle ? handle.selectionContext().text : editor.value.slice(editor.selectionStart, editor.selectionEnd);
  if (!text) return;
  openEditorSearch();
  document.getElementById("editor-search-input").value = text;
  updateEditorSearchResults();
}

// ===== DOCUMENT STATUS LINE =====

// Words and characters of the rendered text (so Markdown syntax isn't
// counted), shown in the status line under the editor. Also keeps the
// formatted view's heading numbering in line with the document's front matter.
// The text Markdown shows as: front matter dropped, comments aren't text.
function markdownAsText(markdown) {
  const tmp = document.createElement("div");
  tmp.innerHTML = renderMarkdownBody(markdown);
  return tmp.textContent || "";
}

function textStats(text) {
  text = text.trim();
  const words = text === "" ? 0 : text.split(/\s+/).length;
  const chars = text.replace(/\s/g, "").length;
  return `${words.toLocaleString()} words · ${text.length.toLocaleString()} characters (${chars.toLocaleString()} without spaces)`;
}

// pane.documentStats: the whole document's counts, kept so a selection
// change only has to count the selection.

function updateDocumentStats() {
  const pane = panes.find((p) => p.id === activePaneId);
  if (!pane) return;
  const tab = getActiveTab();
  if (!currentFilePath || !tab || tab.isMedia || tab.isGraph) {
    pane.documentStats = "";
    showStats(pane);
    updateModeIndicators(pane);
    return;
  }
  const content = document.getElementById("editor").value;
  pane.documentStats = textStats(markdownAsText(content));
  showStats(pane);
  if (isWysiwygActive(pane)) {
    const override = parseNumberSectionsOverride(content);
    setWysiwygNumberSections(pane, override ?? currentNumberSections);
  }
  updateModeIndicators(pane);
}

// The selected text, as shown (null when nothing is selected): in the
// formatted view the text itself, in the Markdown view the selected Markdown
// as it reads, so markup and comments aren't counted.
function selectedTextForStats(pane) {
  if (isWysiwygActive(pane)) {
    const handle = getWysiwygHandle(pane);
    return handle?.hasSelection() ? handle.selectedText() : null;
  }
  const editor = pane.editorEl;
  if (!editor || editor.selectionStart === editor.selectionEnd) return null;
  return markdownAsText(editor.value.slice(editor.selectionStart, editor.selectionEnd));
}

// The status line: the counts for the selection while there is one, else
// for the whole document.
function showStats(pane) {
  const statsEl = pane.containerEl.querySelector(".doc-stats");
  if (!statsEl) return;
  const tab = getActiveTab();
  let selected = null;
  if (pane.documentStats && tab && !tab.isMedia && !tab.isGraph) {
    try {
      selected = selectedTextForStats(pane);
    } catch {}
  }
  statsEl.textContent = selected !== null ? `Selection: ${textStats(selected)}` : pane.documentStats || "";
  statsEl.classList.toggle("doc-stats-selection", selected !== null);
}

// Selection changes (in either view) update the status line, at most once
// per frame. "selectionchange" covers mouse, keyboard and Select All.
let statsFrame = 0;
document.addEventListener(
  "selectionchange",
  () => {
    if (statsFrame) return;
    statsFrame = requestAnimationFrame(() => {
      statsFrame = 0;
      const pane = panes.find((p) => p.id === activePaneId);
      if (pane) showStats(pane);
    });
  },
  true,
);

// ===== PRINT =====

// Render the current document into a disposable, off-screen iframe for
// printing. Wikilinked notes are inlined (like "Export to Word" does) so the
// printed/PDF output is self-contained, and rendering goes through Pandoc,
// with formatted citations and bibliography, matching Word export.
// Defaults to the open document; pass `content`/`filePath` to render another file.
async function buildPrintDocument(
  content = document.getElementById("editor").value,
  filePath = currentFilePath
) {
  if (!filePath) return null;

  const numberSectionsOverride = parseNumberSectionsOverride(content);
  const effectiveNumberSections = numberSectionsOverride ?? currentNumberSections;

  const citationRe = /\[@[^\]]+\]/g;
  const citations = [];
  const contentWithPlaceholders = content.replace(citationRe, (match) => {
    citations.push(match);
    return `ⓘCITATION_PLACEHOLDER_${citations.length - 1}ⓘ`;
  });
  const { text: contentForRender, balloons: commentBalloons } =
    extractComments(contentWithPlaceholders);

  const result = await apiPost("/api/pandoc", {
    markdown: contentForRender,
    file_path: filePath,
    number_sections: effectiveNumberSections,
    inline_wikilinks: true,
  });
  const bodyHtml = restoreComments(result.html, commentBalloons);

  if (printIframe) printIframe.remove();
  const iframe = document.createElement("iframe");
  iframe.style.cssText =
    "position:fixed;top:-10000px;left:-10000px;width:800px;height:600px;";
  iframe.sandbox = "allow-scripts allow-same-origin allow-modals";
  document.body.appendChild(iframe);
  printIframe = iframe;

  await new Promise((resolve) => {
    iframe.addEventListener("load", resolve, { once: true });
    iframe.srcdoc = buildPreviewShell(currentUserCss);
  });

  const doc = iframe.contentDocument;
  // Browsers use the document title to suggest a filename when saving the
  // print output as a PDF, so give it the note's name (no path, no ".md").
  doc.title = filePath.split("/").pop().replace(/\.md$/, "");
  const bodyEl = doc.getElementById("hp-body");
  bodyEl.innerHTML = bodyHtml;
  // Rendered via Pandoc, which numbers sections itself when requested.
  bodyEl.classList.add("pandoc");
  bodyEl.classList.toggle("no-numbering", !effectiveNumberSections);

  // Restore citations in the DOM by walking text nodes and replacing placeholders.
  const walker = doc.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
  const nodesToReplace = [];
  let node;
  while ((node = walker.nextNode())) {
    if (/ⓘCITATION_PLACEHOLDER_\d+ⓘ/.test(node.textContent)) {
      nodesToReplace.push(node);
    }
  }
  for (const textNode of nodesToReplace) {
    const parts = textNode.textContent.split(/(ⓘCITATION_PLACEHOLDER_\d+ⓘ)/);
    const fragment = doc.createDocumentFragment();
    for (const part of parts) {
      const m = part.match(/ⓘCITATION_PLACEHOLDER_(\d+)ⓘ/);
      if (m) {
        fragment.appendChild(doc.createTextNode(citations[parseInt(m[1])]));
      } else if (part) {
        fragment.appendChild(doc.createTextNode(part));
      }
    }
    textNode.parentNode.replaceChild(fragment, textNode);
  }

  rewriteImageSources(bodyEl, filePath);

  const hl = iframe.contentWindow.hljs;
  if (hl) {
    bodyEl.querySelectorAll("pre code").forEach((b) => {
      try {
        hl.highlightElement(b);
      } catch {}
    });
  }

  if (citeBibData && citeBibData.length > 0 && /\[[^\]]*@/.test(content)) {
    await processCitations(bodyEl);
  }

  return iframe;
}

// Snapshot a rendered print iframe as a standalone HTML document:
// root-relative asset URLs (/css/…, /js/…, /api/…) only resolve against this
// app's own server, so they're qualified with the page origin to keep
// working once the document leaves the iframe (opened standalone in the
// desktop print fallback).
function getPrintableHtml(iframe) {
  const doc = iframe?.contentDocument;
  if (!doc) return null;
  const origin = window.location.origin;
  const html = doc.documentElement.outerHTML.replace(
    /(href|src)="\//g,
    `$1="${origin}/`
  );
  return `<!DOCTYPE html>\n${html}`;
}

// Print the current document (wikilinks inlined — see buildPrintDocument).
// The desktop app's WKWebView only exposes window.print() on the top-level
// window (which would print the whole app, not just the document), so there
// we hand the rendered HTML to the native bridge, which opens it in the OS
// default browser and prints it from there. In a plain browser tab the print
// iframe can print itself directly.
async function printPreview() {
  if (!currentFilePath) {
    showStatus("Open a file to print", true);
    return;
  }
  let iframe;
  try {
    showStatus("Preparing document for print…");
    iframe = await buildPrintDocument();
  } catch (err) {
    showStatus(`Error preparing print: ${err.message || err}`, true);
    return;
  }
  if (!iframe) return;

  if (window.pywebview?.api?.print_preview) {
    let html = getPrintableHtml(iframe);
    if (!html) {
      showStatus("Nothing to print");
      return;
    }
    // Auto-open the print dialog once the standalone page has finished loading.
    html = html.replace(
      "</body>",
      `<script>window.addEventListener("load", function () { window.print(); });<\/script></body>`
    );
    window.pywebview.api.print_preview(html);
  } else {
    iframe.contentWindow.print();
  }
}

// ===== FILE MENU =====
//
// The commands of the File menu. In the desktop app the native File menu
// (server/desktop.py) calls window.humdFileCommand(name); the shortcuts are
// handled here as well, so they also work in a browser (where ⌘N and ⌘W stay
// the browser's own). The buttons the menu replaces are hidden in the
// desktop app (body.desktop-app, see styles.css).

const FILE_COMMANDS = {
  "new-file": () => {
    switchSidebarTab("files");
    return promptNewFile();
  },
  "new-folder": () => {
    switchSidebarTab("files");
    return promptNewFolder();
  },
  open: openFileDialog,
  "open-vault": changeVaultFolder,
  close: () => (activeTabId !== null ? closeTab(activeTabId) : undefined),
  save: () => saveCurrentFile(true),
  "save-as": saveFileAs,
  revert: revertToSaved,
  rename: renameCurrentFile,
  reveal: revealCurrentFileInFinder,
  trash: trashCurrentFile,
  "export-pdf": exportToPdf,
  "export-word": exportToWord,
  print: printPreview,
};

function runFileCommand(name) {
  const command = FILE_COMMANDS[name];
  if (!command) return;
  // A dialog (settings, table, quit, …) is in front: leave the document alone.
  if (name !== "save" && document.querySelector("dialog[open]")) return;
  Promise.resolve()
    .then(command)
    .catch((err) => showStatus(`Error: ${apiErrorMessage(err)}`, true));
}
window.humdFileCommand = runFileCommand;

// The File command for a key press: ⌘N, ⌥⌘N, ⌘O, ⇧⌘O, ⌘W, ⌘S, ⇧⌘S, ⌘P (Ctrl
// elsewhere; on a Mac Ctrl+N/O/P move the cursor in text, so ⌘ only).
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
function fileCommandForKey(e) {
  if (!(IS_MAC ? e.metaKey : e.ctrlKey)) return null;
  const key = e.key.length === 1 ? e.key.toLowerCase() : "";
  if (e.altKey) return !e.shiftKey && e.code === "KeyN" ? "new-folder" : null;
  if (e.shiftKey) return { s: "save-as", o: "open-vault" }[key] || null;
  return { n: "new-file", o: "open", w: "close", s: "save", p: "print" }[key] || null;
}

const dirName = (path) => path.slice(0, path.lastIndexOf("/"));

// Open… (⌘O): type part of a file's name, pick it from the list (↑/↓ and
// Enter, or a click), and it opens as if clicked in the file browser.
// Matching: see quick-open.js.
async function openFileDialog() {
  if (!currentVaultPath) {
    showStatus("Choose a vault folder first", true);
    return;
  }
  if (document.getElementById("open-file-dialog")) return;

  const dlg = document.createElement("dialog");
  dlg.id = "open-file-dialog";
  dlg.className = "prompt-dialog open-file-dialog";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "settings-input";
  input.placeholder = "Type the name of a file…";
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("aria-label", "File name");
  const list = document.createElement("ul");
  list.className = "open-file-list";
  list.setAttribute("role", "listbox");
  const hint = document.createElement("p");
  hint.className = "open-file-hint";
  dlg.append(input, list, hint);
  document.body.appendChild(dlg);

  let files = [];
  let loaded = false;
  let matches = [];
  let index = 0;

  const close = () => {
    dlg.close();
    dlg.remove();
  };
  const openMatch = async (i) => {
    const match = matches[i];
    if (!match) return;
    close();
    await loadFile(match.path, { replaceUnedited: true });
  };
  const render = () => {
    list.innerHTML = "";
    matches.forEach((m, i) => {
      const li = document.createElement("li");
      li.className = "ac-item open-file-item" + (i === index ? " active" : "");
      li.setAttribute("role", "option");
      const icon = document.createElement("span");
      icon.className = "tree-file-icon";
      icon.innerHTML = getFileIcon(m.path.split("/").pop());
      const name = document.createElement("span");
      name.className = "ac-label";
      name.textContent = m.name;
      const folder = document.createElement("span");
      folder.className = "open-file-folder";
      folder.textContent = m.folder;
      li.append(icon, name, folder);
      li.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the field
      li.addEventListener("click", () => openMatch(i));
      list.appendChild(li);
    });
    list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
    const q = input.value.trim();
    hint.textContent = !loaded
      ? "Loading…"
      : !q
        ? `${files.length} files in the vault — type part of a name (a / searches folders too)`
        : matches.length
          ? "↑ ↓ to choose, Enter to open"
          : "No file name contains that";
  };
  const update = () => {
    matches = matchVaultFiles(files, currentVaultPath, input.value);
    index = 0;
    render();
  };

  input.addEventListener("input", update);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!matches.length) return;
      index = (index + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      render();
    } else if (e.key === "Enter") {
      e.preventDefault();
      openMatch(index);
    }
  });
  dlg.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  // A click on the backdrop (outside the box) closes it, as Esc does.
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) close();
  });

  dlg.showModal();
  input.focus();
  render();
  try {
    files = await apiFetch(`/api/vault-files?path=${encodeURIComponent(currentVaultPath)}`);
    loaded = true;
  } catch (err) {
    close();
    showStatus(`Couldn't list the vault: ${apiErrorMessage(err)}`, true);
    return;
  }
  if (dlg.isConnected) update();
}

// Save As…: write the document to a new file (inside the vault) and continue
// there, in the same tab. The original file keeps its last saved version.
async function saveFileAs() {
  const tab = getActiveTab();
  if (!currentFilePath || !tab || tab.isGraph || tab.isMedia) {
    showStatus("Open a document first", true);
    return;
  }
  flushRichText();
  const name = currentFilePath.split("/").pop();
  let path;
  if (window.pywebview?.api?.choose_save_path) {
    path = await window.pywebview.api.choose_save_path(dirName(currentFilePath), name, "md");
  } else {
    const res = await apiPost("/api/pick-save-path", {
      prompt: "Save As",
      default_name: name,
      default_dir: dirName(currentFilePath),
    });
    path = res.path;
  }
  if (!path) return;
  if (!/\.md$/i.test(path)) path += ".md";
  if (path === currentFilePath) {
    await saveCurrentFile(true);
    return;
  }
  const vault = (currentVaultPath || "").replace(/\/$/, "");
  if (!vault || !path.startsWith(vault + "/")) {
    showStatus("Save As: choose a location inside the vault folder", true);
    return;
  }
  // The file being replaced may be open in another tab: drop that tab
  // without saving it over the new content.
  const other = tabs.find((t) => t.path === path && t.id !== activeTabId);
  if (other) await closeTab(other.id, true);

  await apiPost("/api/write-file", { path, content: getEditorContent() });
  // The edits now live in the new file: let it take this tab's place.
  isDirty = false;
  tab.isDirty = false;
  tab.edited = false;
  await refreshFileTree();
  await loadFile(path, { replaceUnedited: true });
  await buildLinkIndex();
  showStatus(`Saved as ${path.split("/").pop()}`);
}

// Export as PDF…: the same document as Print, saved as a PDF by the desktop
// app (see Api.export_pdf). A browser's print dialog saves PDFs itself.
async function exportToPdf() {
  if (!currentFilePath) {
    showStatus("Open a file to export", true);
    return;
  }
  if (!window.pywebview?.api?.export_pdf) {
    showStatus("Choose “Save as PDF” in the print dialog");
    await printPreview();
    return;
  }
  showStatus("Preparing PDF…");
  const iframe = await buildPrintDocument();
  const html = iframe && getPrintableHtml(iframe);
  if (!html) {
    showStatus("Nothing to export");
    return;
  }
  const name = currentFilePath.split("/").pop().replace(/\.md$/i, "") + ".pdf";
  const res = await window.pywebview.api.export_pdf(html, name, dirName(currentFilePath));
  if (res?.cancelled) showStatus("PDF export cancelled");
  else if (res?.error) showStatus(`PDF export failed: ${res.error}`, true);
  else showStatus(`Exported ${res.path.split("/").pop()}`);
}

// Move a file or folder to the system Trash (recoverable) and close its tabs
// (for a folder: every tab under it) without saving them. Used by dragging
// onto the Trash button and by File > Move to Trash.
async function trashPath(filePath) {
  await apiPost("/api/trash-file", { path: filePath });
  for (const t of tabs.filter((t) => t.path === filePath || t.path.startsWith(filePath + "/"))) {
    await closeTab(t.id, true);
  }
  await refreshFileTree();
  await buildLinkIndex();
  maybeGitCommit();
  showStatus(`Moved "${filePath.split("/").pop()}" to Trash`);
}

// The open file (document or image/PDF viewer) a File command acts on.
function activeFileTab() {
  const tab = getActiveTab();
  if (!tab || tab.isGraph) {
    showStatus("Open a file first", true);
    return null;
  }
  return tab;
}

// Rename…: the file's name in the file browser becomes editable, as when
// hovering it, so it's renamed the same way ([[wikilinks]] to it follow).
async function renameCurrentFile() {
  const tab = activeFileTab();
  if (!tab) return;
  switchSidebarTab("files");
  await revealFileInTree(tab.path);
  const item = [...document.querySelectorAll("#file-tree .file-item")].find(
    (li) => li.dataset.path === tab.path,
  );
  const nameEl = item?.querySelector(".tree-item-name");
  if (!nameEl) {
    showStatus("The file isn't shown in the file browser", true);
    return;
  }
  item.scrollIntoView({ block: "nearest" });
  await startInlineRename(nameEl, tab.path);
}

async function revealCurrentFileInFinder() {
  const tab = activeFileTab();
  if (tab) await apiPost("/api/reveal-file", { path: tab.path });
}

// Move to Trash: unsaved changes are saved first, so the file in the Trash
// is the latest version (Finder's Put Back restores it).
async function trashCurrentFile() {
  const tab = activeFileTab();
  if (!tab) return;
  if (tab.id === activeTabId && !tab.isMedia) await saveCurrentFile();
  await trashPath(tab.path);
}

// Revert to Saved: drop the unsaved changes and show the file as saved on
// disk. Undoable: ⌘Z brings the changes back.
async function revertToSaved() {
  const tab = activeFileTab();
  if (!tab) return;
  if (tab.isMedia) {
    showStatus("Nothing to revert in a viewer", true);
    return;
  }
  flushRichText(); // edits still waiting in the formatted view
  clearTimeout(autoSaveDebounceTimer);
  const { content } = await apiFetch(`/api/read-file?path=${encodeURIComponent(tab.path)}`);
  if (content === getEditorContent()) {
    isDirty = false;
    tab.isDirty = false;
    renderTabBar();
    showStatus("No unsaved changes");
    return;
  }
  snapshotForUndo();
  setEditorContent(content);
  isDirty = false;
  tab.isDirty = false;
  tab.content = content;
  updateDocumentStats();
  renderEditorCommentGutter();
  buildOutline();
  buildLinksPanel();
  renderTabBar();
  await updateTagsBar(tab.path);
  showStatus("Reverted to the saved version (⌘Z undoes this)");
}

// Cmd+click in the file tree: render a file (same pipeline as print) and show
// it as a standalone, scrollable HTML page in its own window. In the desktop
// app the native bridge opens a new window; in a browser the caller must pass
// a `popup` it opened synchronously in the click handler (popup blockers
// reject window.open after an await).
async function openFileInHtmlWindow(path, popup = null) {
  const title = path.split("/").pop().replace(/\.md$/, "");
  try {
    showStatus(`Rendering ${title}…`);
    const result = await apiFetch(`/api/read-file?path=${encodeURIComponent(path)}`);
    const iframe = await buildPrintDocument(result.content ?? "", path);
    const html = iframe && getPrintableHtml(iframe);
    if (!html) throw new Error("nothing to show");

    if (window.pywebview?.api?.open_html_window) {
      await window.pywebview.api.open_html_window(html, title);
    } else if (popup && !popup.closed) {
      popup.document.open();
      popup.document.write(html);
      popup.document.close();
    } else {
      throw new Error("the new window was blocked");
    }
    showStatus(`Opened ${title} in a new window`);
  } catch (err) {
    popup?.close();
    showStatus(`Error opening ${title}: ${err.message || err}`, true);
  }
}

// ===== FILE SAVE =====

// `reloadCites` re-reads the bibliography from disk and refreshes the preview so
// external changes to the citation file are picked up. Skipped for auto-save
// (which calls this on a typing debounce) to avoid re-parsing it constantly.
async function saveCurrentFile(reloadCites = false) {
  flushRichText(); // edits still waiting in the formatted view
  if (!currentFilePath || !isDirty) return;
  try {
    const content = getEditorContent();
    await apiPost("/api/write-file", { path: currentFilePath, content });
    isDirty = false;
    const cur = getActiveTab();
    if (cur) {
      cur.isDirty = false;
      cur.content = content;
    }
    renderTabBar();
    await buildLinkIndex();
    await updateTagsBar(currentFilePath);
    if (reloadCites && currentBibPath) await loadCitations();
    showStatus("Saved");
  } catch (error) {
    showStatus(`Error saving: ${error.message || error}`);
  }
}

// ===== WIKILINKS & TAGS =====

async function buildLinkIndex() {
  try {
    const index = await apiPost("/api/build-link-index", { vault_path: currentVaultPath });
    noteIndexCache = index.notes || {};
    tagIndexCache = index.tag_index || {};
    untaggedCache = index.untagged || [];
    backlinksCache = index.backlinks || {};
    recordsCache = index.records || {};
    if (activeSidebarTab === "tags") buildTagsPanel();
    if (activeSidebarTab === "links") buildLinksPanel();
  } catch (error) {
    console.warn("Failed to build link index:", error);
  }
}

// Open the note a [[wikilink]] points to ("note", "folder/note", "note#heading").
function openWikilink(target) {
  const name = target.split("#")[0].trim();
  if (!name) return; // [[#heading]]: this note
  const path = findNoteByName(name);
  if (path) loadFile(path);
  else showStatus(`Note not found: ${name}`, true);
}

function findNoteByName(name) {
  // A wikilink target may carry a folder prefix (e.g. "folder/note"); resolve
  // by the bare note name.
  const normalized = name.split("/").pop().toLowerCase().trim();
  // Prefer the link index — it covers the whole vault, including folders the
  // file tree hasn't lazily loaded yet.
  if (noteIndexCache[normalized]) return noteIndexCache[normalized];
  const walk = (nodes) => {
    for (const node of nodes) {
      if (!node.is_dir) {
        if (node.name.replace(/\.md$/, "").toLowerCase() === normalized) return node.path;
      } else if (node.children) {
        const found = walk(node.children);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(fileTreeCache);
}

async function updateTagsBar(filePath) {
  try {
    const tags = await apiFetch(
      `/api/tags?vault_path=${encodeURIComponent(currentVaultPath)}&note_path=${encodeURIComponent(filePath)}`,
    );
    const container = document.getElementById("note-tags");
    container.innerHTML = "";
    if (!tags || tags.length === 0) return;
    tags.forEach((tag) => {
      const span = document.createElement("span");
      span.className = "tag";
      span.textContent = tag;
      container.appendChild(span);
    });
  } catch (error) {
    console.warn("Failed to update tags:", error);
  }
}

// Re-read open tabs whose on-disk content changed underneath us (e.g. after a
// rename rewrites wikilinks, or an external edit). Dirty tabs are left alone so
// unsaved work is never clobbered.
async function reloadCleanTabsFromDisk() {
  for (const t of tabs) {
    if (t.isMedia || t.isGraph) continue; // no text to reload
    if (t.id === activeTabId ? isDirty : t.isDirty) continue;
    try {
      const { content } = await apiFetch(`/api/read-file?path=${encodeURIComponent(t.path)}`);
      if (content === t.content) continue;
      t.content = content;
      if (t.id === activeTabId) {
        setEditorContent(content);
        updateDocumentStats();
        renderEditorCommentGutter();
        if (activeSidebarTab === "links") buildLinksPanel();
      }
    } catch (_) {}
  }
}

// ===== FILE WATCHING (polling) =====

async function initializeFileWatcher() {
  if (!currentVaultPath) return;
  try {
    const first = await apiFetch(`/api/vault-hash?path=${encodeURIComponent(currentVaultPath)}`);
    vaultHashCache = first.hash;
    vaultTreeHashCache = first.tree;
  } catch (_) {}

  // Apply changes made on disk (by this app or another one). A saved note
  // only reloads tabs and the link index; the file browser is redrawn only
  // when its contents changed (added, removed, renamed or moved items).
  let syncing = false;
  async function syncWithDisk(settle = 0) {
    if (syncing || !currentVaultPath) return;
    syncing = true;
    try {
      const result = await apiFetch(`/api/vault-hash?path=${encodeURIComponent(currentVaultPath)}`);
      const notesChanged = result.hash !== vaultHashCache;
      const treeChanged = result.tree !== vaultTreeHashCache;
      if (!notesChanged && !treeChanged) return;
      vaultHashCache = result.hash;
      vaultTreeHashCache = result.tree;
      if (settle) await new Promise((r) => setTimeout(r, settle)); // let a burst of writes finish
      if (treeChanged) await refreshFileTree();
      await buildLinkIndex();
      if (notesChanged) await reloadCleanTabsFromDisk();
    } catch (_) {
      // try again on the next tick
    } finally {
      syncing = false;
    }
  }

  setInterval(() => {
    // Skip the disk scan while the window is hidden — nothing's changing on
    // screen, and we re-sync as soon as it's focused again (below).
    if (!document.hidden) syncWithDisk(500);
  }, 3000);

  // Re-sync immediately when the window regains focus after being hidden.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) syncWithDisk();
  });
}

// ===== SIDEBAR TABS =====

function switchSidebarTab(tab) {
  activeSidebarTab = tab;
  document.querySelectorAll(".sidebar-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  document.getElementById("file-tree-container").style.display = tab === "files" ? "" : "none";
  document.getElementById("outline-container").style.display = tab === "outline" ? "block" : "none";
  document.getElementById("links-container").style.display = tab === "links" ? "block" : "none";
  document.getElementById("tags-container").style.display = tab === "tags" ? "block" : "none";
  document.getElementById("search-container").style.display = tab === "search" ? "flex" : "none";
  document.getElementById("new-file-btn").style.display = tab === "files" ? "" : "none";
  document.getElementById("new-folder-btn").style.display = tab === "files" ? "" : "none";
  if (tab === "outline") buildOutline();
  if (tab === "links") buildLinksPanel();
  if (tab === "tags") buildTagsPanel();
  if (tab === "search") document.getElementById("search-input").focus();
}

// ===== SEARCH PANEL =====

let searchDebounceTimer = null;
let searchMode = "words"; // "words" (live substring search) | "llm" (ask on Enter)
let searchZotero = true; // LLM mode: also look for sources in Zotero

function onSearchInput() {
  if (searchMode !== "words") return;
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(runSearch, 200);
}

function onSearchKeydown(e) {
  if (searchMode === "llm" && e.key === "Enter") {
    e.preventDefault();
    runLlmSearch();
  }
}

function setSearchMode(mode) {
  searchMode = mode;
  document.querySelectorAll("#search-mode button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });
  const input = document.getElementById("search-input");
  input.placeholder = mode === "llm" ? "Ask a question about your notes… (Enter)" : "Search notes…";
  input.focus();
  document.getElementById("search-zotero-option").hidden = mode !== "llm";
  document.getElementById("search-results").innerHTML = "";
  if (mode === "words") runSearch();
  else resumeLlmSearch();
}

async function onSearchZoteroChange(e) {
  searchZotero = e.target.checked;
  try {
    await apiPost("/api/settings", { searchZotero });
  } catch (err) {
    console.warn("Failed to save search setting:", err);
  }
}

// ----- LLM search -----
// The server finds the passages that match the question (server/mdsearch.py)
// and has the AI model answer from them. One AI job at a time; progress is
// polled.

let llmPollGen = 0;
let lastLlmJob = null; // last status from the server, re-rendered with the Zotero results
// Zotero results for the last question:
// { query, state: "loading" | "done" | "error", results, error }
let llmZotero = null;

function apiErrorMessage(error) {
  const msg = error.message || String(error);
  try {
    return JSON.parse(msg).error || msg;
  } catch {
    return msg;
  }
}

async function runLlmSearch() {
  const query = document.getElementById("search-input").value.trim();
  if (!query || !currentVaultPath) return;
  llmZotero = null;
  if (searchZotero) runLlmZoteroSearch(query);
  try {
    await apiPost("/api/llm-search", { vault_path: currentVaultPath, q: query });
  } catch (error) {
    showStatus(apiErrorMessage(error), true);
    // The Zotero results can still be shown without an answer from the notes.
    lastLlmJob = null;
    renderLlmJob(null);
    return;
  }
  pollLlmSearch();
}

// Ask Zotero (semantic search) for sources on the same question; shown below the answer.
async function runLlmZoteroSearch(query) {
  const entry = { query, state: "loading", results: [], error: "" };
  llmZotero = entry;
  if (searchMode === "llm") renderLlmJob(lastLlmJob);
  try {
    const res = await apiPost("/api/zotero-search", { query });
    entry.results = res.results;
    entry.state = "done";
  } catch (error) {
    entry.error = apiErrorMessage(error);
    entry.state = "error";
  }
  if (llmZotero === entry && searchMode === "llm") renderLlmJob(lastLlmJob);
}

// Show the current/last answer when switching to LLM mode (e.g. after
// switching away mid-answer), and keep polling if it's still running.
async function resumeLlmSearch() {
  try {
    const job = await apiFetch("/api/ai-status");
    if (searchMode !== "llm" || (job.kind && job.kind !== "search")) return;
    if (job.state === "running") pollLlmSearch();
    else if (job.state !== "idle" || llmZotero) renderLlmJob(job.state === "idle" ? null : job);
  } catch {
    /* nothing to show */
  }
}

async function pollLlmSearch() {
  const gen = ++llmPollGen;
  while (gen === llmPollGen) {
    let job;
    try {
      job = await apiFetch("/api/ai-status");
    } catch (error) {
      showStatus(`LLM search failed: ${apiErrorMessage(error)}`, true);
      return;
    }
    if (gen !== llmPollGen || job.kind !== "search") return;
    if (searchMode === "llm") renderLlmJob(job);
    if (job.state !== "running") return;
    await new Promise((r) => setTimeout(r, 400));
  }
}

function openLlmSource(path, line) {
  loadFile(path).then(() => scrollEditorToLine(line - 1));
}

// Answer text with [file:line] citations (also "[a.md:3, b.md:10]") turned
// into links that open the note at that line.
function renderLlmAnswer(text, sources) {
  const pathFor = (file) =>
    sources.find((s) => s.file === file)?.path || `${currentVaultPath}/${file}`;
  return escapeHtml(text).replace(/\[([^[\]\n]+)\]/g, (whole, inner) => {
    const parts = inner.split(/\s*[;,]\s*/);
    const refs = parts.map((p) => p.match(/^(.+):(\d+)$/));
    if (refs.some((m) => !m)) return whole;
    const links = refs.map(
      ([part, file, line]) =>
        `<a href="#" class="llm-cite" data-path="${escapeHtml(pathFor(file))}" data-line="${line}">${part}</a>`,
    );
    return `[${links.join(", ")}]`;
  });
}

function renderLlmJob(job) {
  lastLlmJob = job;
  const results = document.getElementById("search-results");
  results.innerHTML = "";
  if (job) renderLlmAnswerBox(results, job);
  renderLlmZotero(results);
}

// Sources from Zotero for the same question.
function renderLlmZotero(results) {
  const z = llmZotero;
  if (!z || (lastLlmJob && lastLlmJob.query && lastLlmJob.query !== z.query)) return;
  const head = document.createElement("li");
  head.className = "llm-sources-head";
  head.textContent = "Zotero";
  results.appendChild(head);
  if (z.state !== "done" || !z.results.length) {
    const li = document.createElement("li");
    li.className = z.state === "error" ? "llm-error" : "llm-status";
    li.textContent =
      z.state === "loading"
        ? "Searching your Zotero library…"
        : z.state === "error"
          ? z.error
          : "No matching sources found in your Zotero library.";
    results.appendChild(li);
    return;
  }
  for (const r of z.results) results.appendChild(buildZotSeekItem(r, insertCitationAtCursor));
}

function renderLlmAnswerBox(results, job) {
  const box = document.createElement("li");
  box.className = "llm-result";

  const question = document.createElement("div");
  question.className = "llm-question";
  question.textContent = job.query || "";
  box.appendChild(question);

  if (job.state === "running") {
    const status = document.createElement("div");
    status.className = "llm-status";
    status.textContent = job.status || "Working …";
    box.appendChild(status);
  }
  if (job.answer) {
    const answer = document.createElement("div");
    answer.className = "llm-answer";
    answer.innerHTML = renderLlmAnswer(job.answer, job.sources || []);
    answer.querySelectorAll("a.llm-cite").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        openLlmSource(a.dataset.path, Number(a.dataset.line));
      });
    });
    box.appendChild(answer);
  }
  if (job.state === "error") {
    const err = document.createElement("div");
    err.className = "llm-error";
    err.textContent = job.error || "LLM search failed";
    box.appendChild(err);
  }
  results.appendChild(box);

  if ((job.sources || []).length > 0) {
    const head = document.createElement("li");
    head.className = "llm-sources-head";
    head.textContent = "Sources";
    results.appendChild(head);
    job.sources.forEach((s) => {
      const li = document.createElement("li");
      li.className = "search-file";
      const name = document.createElement("div");
      name.className = "search-file-name";
      name.innerHTML =
        `<span class="tree-file-icon">${getFileIcon(s.file)}</span>` +
        `<span class="tree-item-name">${escapeHtml(s.file)}:${s.line}</span>`;
      name.title = s.path;
      name.addEventListener("click", () => openLlmSource(s.path, s.line));
      li.appendChild(name);
      const snippet = document.createElement("div");
      snippet.className = "search-match";
      snippet.textContent = s.text.length > 200 ? s.text.slice(0, 200) + "…" : s.text;
      snippet.addEventListener("click", () => openLlmSource(s.path, s.line));
      li.appendChild(snippet);
      results.appendChild(li);
    });
  }
}

async function runSearch() {
  const query = document.getElementById("search-input").value.trim();
  const results = document.getElementById("search-results");
  results.innerHTML = "";
  // Require a couple of characters before scanning the vault — single-letter
  // queries match almost everything and aren't worth the full pass.
  if (query.length < 2 || !currentVaultPath) return;

  let hits;
  try {
    hits = await apiFetch(
      `/api/search?vault_path=${encodeURIComponent(currentVaultPath)}&q=${encodeURIComponent(query)}`,
    );
  } catch (error) {
    showStatus(`Search failed: ${error.message || error}`, true);
    return;
  }

  if (hits.length === 0) {
    const li = document.createElement("li");
    li.className = "links-empty";
    li.textContent = "No matches";
    results.appendChild(li);
    return;
  }

  hits.forEach((hit) => {
    const fileLi = document.createElement("li");
    fileLi.className = "search-file";

    const head = document.createElement("div");
    head.className = "search-file-name";
    head.innerHTML =
      `<span class="tree-file-icon">${getFileIcon(hit.path)}</span>` +
      `<span class="tree-item-name">${escapeHtml(hit.name)}</span>`;
    head.title = hit.path;
    head.addEventListener("click", () => loadFile(hit.path));
    fileLi.appendChild(head);

    (hit.matches || []).forEach((m) => {
      const matchEl = document.createElement("div");
      matchEl.className = "search-match";
      matchEl.innerHTML = highlightQuery(m.text, query);
      matchEl.title = `Line ${m.line}`;
      matchEl.addEventListener("click", async () => {
        await loadFile(hit.path);
        scrollEditorToLine(m.line - 1);
      });
      fileLi.appendChild(matchEl);
    });

    results.appendChild(fileLi);
  });
}

function escapeHtml(s) {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function highlightQuery(text, query) {
  const escaped = escapeHtml(text);
  const q = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped.replace(new RegExp(q, "ig"), (m) => `<mark>${m}</mark>`);
}

// ===== OUTLINE =====

function stripMarkdown(text) {
  return text
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

function headerSlug(text) {
  return Array.from(text.toLowerCase())
    .map((c) => (/[a-z0-9]/.test(c) ? c : c === " " ? "-" : ""))
    .join("")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildOutline() {
  const list = document.getElementById("outline-list");
  list.innerHTML = "";
  const content = document.getElementById("editor").value;
  if (!content || !currentFilePath) {
    const li = document.createElement("li");
    li.className = "outline-empty";
    li.textContent = currentFilePath ? "No headings found" : "No file open";
    list.appendChild(li);
    return;
  }
  const lines = content.split("\n");
  const headers = [];
  lines.forEach((line, lineIndex) => {
    const match = line.match(/^(#{1,6})\s+(.+)/);
    // Drop any trailing Pandoc heading attributes ({-}, {.unnumbered}, {#id}).
    if (match) {
      const attr = parseHeadingAttrs(match[2].trim());
      headers.push({
        level: match[1].length,
        text: attr.text,
        unnumbered: attr.unnumbered,
        lineIndex,
      });
    }
  });
  if (headers.length === 0) {
    const li = document.createElement("li");
    li.className = "outline-empty";
    li.textContent = "No headings found";
    list.appendChild(li);
    return;
  }
  // Hierarchical section numbers (1, 1.1, …) matching the preview; unnumbered
  // headings ({-}/{.unnumbered}) are skipped and don't affect the count.
  const counters = [0, 0, 0, 0, 0, 0];
  headers.forEach(({ level, text, lineIndex, unnumbered }) => {
    let number = "";
    if (!unnumbered) {
      counters[level - 1]++;
      for (let i = level; i < 6; i++) counters[i] = 0;
      number = counters.slice(0, level).join(".");
    }
    const display = stripMarkdown(text);
    const label = number ? `${number}  ${display}` : display;
    const li = document.createElement("li");
    li.className = `outline-item h${level}`;
    li.textContent = label;
    li.title = label;
    li.addEventListener("click", () => scrollEditorToLine(lineIndex));
    list.appendChild(li);
  });
}

// Scroll the document to a source line (outline, search hits, LLM sources),
// in whichever view is showing.
function scrollEditorToLine(lineIndex) {
  const pane = panes.find((p) => p.id === activePaneId);
  if (pane && isWysiwygActive(pane)) {
    scrollRichTextToLine(pane, lineIndex);
    return;
  }
  const editor = document.getElementById("editor");
  const lines = editor.value.split("\n");
  let charOffset = 0;
  for (let i = 0; i < lineIndex; i++) charOffset += (lines[i]?.length ?? 0) + 1;

  const style = getComputedStyle(editor);
  const mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "absolute",
    visibility: "hidden",
    overflow: "hidden",
    width: editor.clientWidth + "px",
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    lineHeight: style.lineHeight,
    paddingTop: style.paddingTop,
    paddingBottom: style.paddingBottom,
    paddingLeft: style.paddingLeft,
    paddingRight: style.paddingRight,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    boxSizing: "border-box",
  });
  mirror.appendChild(document.createTextNode(editor.value.substring(0, charOffset)));
  const marker = document.createElement("span");
  marker.textContent = "​";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  editor.scrollTop = marker.offsetTop;
  document.body.removeChild(mirror);
}

// In the formatted view there are no source lines: a heading line scrolls to
// the same-numbered heading; another line to the first block (paragraph, list
// item, …) containing its text — the same occurrence as in the source —
// and failing that to the same relative position.
function scrollRichTextToLine(pane, lineIndex) {
  const root = getWysiwygRoot(pane);
  if (!root) return;
  const lines = document.getElementById("editor").value.split("\n");
  const line = lines[lineIndex] ?? "";
  const headingRe = /^#{1,6}\s+\S/;
  let target = null;
  if (headingRe.test(line)) {
    const nth = lines.slice(0, lineIndex).filter((l) => headingRe.test(l)).length;
    target = root.querySelectorAll("h1, h2, h3, h4, h5, h6")[nth] || null;
  } else {
    const needle = stripMarkdown(line.replace(/^\s*([-*+>]|\d+[.)])\s+/, "")).trim().slice(0, 40);
    if (needle) {
      const nth = lines.slice(0, lineIndex).filter((l) => stripMarkdown(l).includes(needle)).length;
      const blocks = [...root.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, td, th, pre")].filter(
        (el) => el.textContent.includes(needle) && !el.querySelector("p, li"),
      );
      target = blocks[nth] || blocks[0] || null;
    }
  }
  if (target) {
    target.scrollIntoView({ block: headingRe.test(line) ? "start" : "center" });
    return;
  }
  const scroller = root.closest(".milkdown") || root;
  scroller.scrollTop =
    (lineIndex / Math.max(1, lines.length - 1)) * (scroller.scrollHeight - scroller.clientHeight);
}

// ===== LINKS PANEL =====

function buildLinksPanel(focusFootnoteNum) {
  const list = document.getElementById("links-list");
  list.innerHTML = "";

  // When rich-text mode is on, footnote bodies live only in the Milkdown doc
  // (hidden inline) — surface and edit them here.
  const wysiwygPane = panes.find((p) => p.id === activePaneId && isWysiwygActive(p));
  if (wysiwygPane) {
    const footnotes = getWysiwygFootnotes(wysiwygPane);
    const header = document.createElement("li");
    header.className = "links-section";
    header.textContent = "Footnotes";
    list.appendChild(header);
    if (footnotes.length === 0) {
      const empty = document.createElement("li");
      empty.className = "links-empty";
      empty.textContent = "None";
      list.appendChild(empty);
    }
    footnotes.forEach((fn, i) => {
      const li = document.createElement("li");
      li.className = "footnote-panel-item";
      const num = document.createElement("span");
      num.className = "fn-num";
      num.textContent = `${i + 1}.`;
      // Plain text until clicked; swapped for the textarea while it has focus.
      const text = document.createElement("div");
      text.className = "fn-text";
      text.title = "Click to edit";
      text.tabIndex = 0;
      const showText = (value) => {
        const empty = !value.trim();
        text.textContent = empty ? "(empty — click to edit)" : value;
        text.classList.toggle("empty", empty);
      };
      showText(fn.content);
      const ta = document.createElement("textarea");
      ta.value = fn.content;
      ta.rows = 1;
      ta.spellcheck = true;
      let t = null;
      // A footnote's text doesn't change the serialised text, so Milkdown
      // reports no change: write it back (and mark the note edited) here.
      const commit = () => {
        setWysiwygFootnoteContent(wysiwygPane, fn.pos, ta.value);
        flushRichText();
      };
      const fitToContent = () => {
        ta.style.height = "auto";
        // scrollHeight leaves out the border, which the height includes.
        ta.style.height = `${ta.scrollHeight + ta.offsetHeight - ta.clientHeight}px`;
      };
      const startEditing = () => {
        if (!text.isConnected) return;
        text.replaceWith(ta);
        fitToContent();
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      };
      // On mousedown, not click: a footnote being edited closes as this one
      // opens, which can move this one out from under the pointer before mouseup.
      text.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        startEditing();
      });
      text.addEventListener("click", startEditing);
      text.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        startEditing();
      });
      ta.addEventListener("input", () => {
        fitToContent();
        clearTimeout(t);
        t = setTimeout(commit, 250);
      });
      ta.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        ta.blur();
      });
      ta.addEventListener("blur", () => {
        clearTimeout(t);
        commit();
        // Only the window lost focus (switching apps): carry on editing on return.
        if (document.activeElement === ta) return;
        showText(ta.value);
        if (ta.isConnected) ta.replaceWith(text);
      });
      li.appendChild(num);
      li.appendChild(text);
      list.appendChild(li);
      if (focusFootnoteNum === i + 1) {
        requestAnimationFrame(() => {
          startEditing();
          ta.scrollIntoView({ block: "nearest" });
        });
      }
    });
  }

  if (!currentFilePath) {
    const li = document.createElement("li");
    li.className = "links-empty";
    li.textContent = "No file open";
    list.appendChild(li);
    return;
  }

  // Outgoing links: distinct wikilink targets in the current note.
  const content = getEditorContent();
  const wikilinkRe = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
  const seen = new Set();
  const outgoing = [];
  let match;
  while ((match = wikilinkRe.exec(content)) !== null) {
    const stem = match[1].trim();
    if (stem && !seen.has(stem.toLowerCase())) {
      seen.add(stem.toLowerCase());
      outgoing.push(stem);
    }
  }

  // Incoming links (backlinks): notes whose wikilinks resolve to this note.
  // The index keys backlinks by target name; match the current note's stem.
  const myStem = currentFilePath.split("/").pop().replace(/\.md$/, "");
  const myKey = myStem.toLowerCase();
  let incoming = [];
  for (const [target, sources] of Object.entries(backlinksCache)) {
    if (target.toLowerCase() === myKey) incoming = incoming.concat(sources);
  }
  incoming = [...new Set(incoming)].filter((s) => s.toLowerCase() !== myKey).sort();

  // References: distinct citation keys in the current note. Parse each [@...]
  // block with parseCitationInner so multi-cites ([@a; @b]) and locators
  // ([@a, p. 5]) yield clean keys rather than raw captured text.
  // For each key also how it is cited ("p. 12", "see, chap. 3"), with the line
  // of each citation so a click can go there.
  const citeBlockRe = /\[[^\]]*@[^\]]+\]/g;
  const refSeen = new Set();
  const references = [];
  const citedAs = new Map(); // key -> [{ text, line }]
  let citMatch;
  while ((citMatch = citeBlockRe.exec(content)) !== null) {
    const inner = citMatch[0].slice(1, -1); // strip surrounding [ ]
    const line = content.slice(0, citMatch.index).split("\n").length - 1;
    for (const segment of inner.split(";")) {
      const m = segment.trim().match(/(^|[\s-])-?@([^\s,;]+)/);
      if (!m) continue;
      const s = segment.trim();
      const key = m[2];
      const at = s.indexOf(`@${key}`);
      const prefix = s.slice(0, at).replace(/-$/, "").trim();
      const specifier = citationSpecifier(s.slice(at + 1 + key.length));
      const text = [prefix, specifier].filter(Boolean).join(", ") || "(no page)";
      const page = Number(specifier.match(/^pp?\.\s*(\d+)/)?.[1]) || null;
      if (!refSeen.has(key.toLowerCase())) {
        refSeen.add(key.toLowerCase());
        references.push(key);
        citedAs.set(key, []);
      }
      const uses = citedAs.get(references.find((r) => r.toLowerCase() === key.toLowerCase()));
      uses.push({ text, line, page });
    }
  }
  references.sort((a, b) => a.localeCompare(b));

  const openByStem = async (stem) => {
    const path = findNoteByName(stem);
    if (path) await loadFile(path);
    else showStatus(`Note not found: ${stem}`);
  };

  const addSection = (title, stems) => {
    const header = document.createElement("li");
    header.className = "links-section";
    header.textContent = title;
    list.appendChild(header);
    if (stems.length === 0) {
      const empty = document.createElement("li");
      empty.className = "links-empty";
      empty.textContent = "None";
      list.appendChild(empty);
      return;
    }
    stems.forEach((stem) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.textContent = stem;
      a.addEventListener("click", () => openByStem(stem));
      li.appendChild(a);
      list.appendChild(li);
    });
  };

  // References render as the full formatted bibliography entry (same output as
  // the preview's reference list), via citation-js. Falls back to the raw key
  // when no bibliography is loaded or a key is missing from it.
  const addReferencesSection = (title, citKeys) => {
    const header = document.createElement("li");
    header.className = "links-section";
    header.textContent = title;
    list.appendChild(header);
    if (citKeys.length === 0) {
      const empty = document.createElement("li");
      empty.className = "links-empty";
      empty.textContent = "None";
      list.appendChild(empty);
      return;
    }

    let allCite = null;
    const refMap = {};
    if (citeBibData && citeBibData.length > 0 && Cite) {
      citeBibData.forEach((ref) => {
        refMap[ref.id] = ref;
      });
      try {
        allCite = new Cite(citeBibData);
      } catch {
        allCite = null;
      }
    }
    const template = citeTemplateName || "apa";

    citKeys.forEach((key) => {
      const li = document.createElement("li");
      li.className = "reference-item";
      li.title = key; // Show the citation key on hover
      // Format as HTML so emphasis (italic titles etc.) is preserved, mirroring
      // the preview's reference list. citation-js wraps the entry in a
      // .csl-entry container; we lift out its inner HTML for the list item.
      let html = null;
      if (allCite && refMap[key]) {
        try {
          const formatted = allCite.format("bibliography", {
            format: "html",
            template,
            entry: [key],
            nosort: true,
          });
          const tmp = document.createElement("div");
          tmp.innerHTML = formatted;
          const entryEl = tmp.querySelector(".csl-entry");
          const inner = (entryEl ? entryEl.innerHTML : tmp.innerHTML).trim();
          if (inner) html = inner;
        } catch {
          /* fall back to key */
        }
      }
      if (html) li.innerHTML = html;
      else li.textContent = key;
      // How the note cites it: each one jumps to its citation.
      const uses = citedAs.get(key) || [];
      if (uses.length) {
        const cited = document.createElement("div");
        cited.className = "reference-cited";
        uses.forEach((use, i) => {
          if (i) cited.appendChild(document.createTextNode(" · "));
          const a = document.createElement("a");
          a.textContent = use.text;
          a.title =
            (use.page ? `Open the PDF in Zotero at page ${use.page}` : "Show this reference in Zotero") +
            `\n⌥-click: go to this citation (line ${use.line + 1})`;
          a.addEventListener("click", (e) => {
            if (e.altKey) scrollEditorToLine(use.line);
            else openReferenceInZotero(key, use.page);
          });
          cited.appendChild(a);
        });
        li.appendChild(cited);
      }
      list.appendChild(li);
    });
  };

  addSection("Links", outgoing);
  addSection("Backlinks", incoming);
  addReferencesSection("References", references);
}

// Open a cited reference in Zotero: its PDF at `page` (a printed page number)
// if there is one, else the item itself.
async function openReferenceInZotero(citekey, page) {
  try {
    const res = await apiPost("/api/zotero-reference-link", { citekey, page });
    openExternalUrl(res.url);
    showStatus(res.note);
  } catch (err) {
    showStatus(apiErrorMessage(err), true);
  }
}

// ===== TAGS PANEL =====

function renderTagRow(entry) {
  const li = document.createElement("li");
  li.className = "tag-item";
  li.dataset.tag = entry.name.toLowerCase();

  const header = document.createElement("button");
  header.className = "tag-row";
  header.setAttribute("aria-expanded", "false");
  header.innerHTML =
    `<span class="tag-chevron">${ICON_CHEVRON}</span>` +
    `<span class="tag-name">#${entry.name}</span>` +
    `<span class="tag-count">${entry.count}</span>`;

  const files = document.createElement("ul");
  files.className = "tag-files";
  files.style.display = "none";

  if (entry.untagged) {
    const actionLi = document.createElement("li");
    actionLi.className = "tag-files-action";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Suggest tags for these notes…";
    btn.title = "Suggest tags from similar notes, with the AI model";
    btn.addEventListener("click", () => runSuggestTagsForNotes(entry.files));
    actionLi.appendChild(btn);
    files.appendChild(actionLi);
  }

  (entry.files || []).forEach((path) => {
    const name = path.split("/").pop();
    // Render exactly like a file in the file tree (icon + name).
    const fileLi = document.createElement("li");
    fileLi.className = "file-item";
    fileLi.dataset.path = path;
    fileLi.title = path;
    const iconEl = document.createElement("span");
    iconEl.className = "tree-file-icon";
    iconEl.innerHTML = getFileIcon(name);
    const nameEl = document.createElement("span");
    nameEl.className = "tree-item-name";
    nameEl.textContent = name;
    fileLi.appendChild(iconEl);
    fileLi.appendChild(nameEl);
    fileLi.addEventListener("click", () => loadFile(path));
    files.appendChild(fileLi);
  });

  header.addEventListener("click", () => {
    const open = files.style.display !== "none";
    files.style.display = open ? "none" : "block";
    header.setAttribute("aria-expanded", String(!open));
    li.classList.toggle("expanded", !open);
  });

  li.appendChild(header);
  li.appendChild(files);
  return li;
}

// Expand a tag row by name and scroll it into view (used when a #tag is
// clicked in the preview).
function expandTag(tagName) {
  const key = (tagName || "").toLowerCase();
  const list = document.getElementById("tags-list");
  const li = [...list.querySelectorAll(".tag-item")].find((el) => el.dataset.tag === key);
  if (!li) return;
  const files = li.querySelector(".tag-files");
  if (files && files.style.display === "none") li.querySelector(".tag-row").click();
  li.scrollIntoView({ block: "nearest" });
}

function buildTagsPanel() {
  const list = document.getElementById("tags-list");
  list.innerHTML = "";

  // A tag's count is its number of notes, not of times it's used.
  const entries = Object.values(tagIndexCache).map((entry) => {
    const files = entry.files || [];
    return { ...entry, files, count: files.length };
  });
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  // Already limited to the "tagIncludedFolders" of the settings by the server.
  const untagged = untaggedCache;

  // Pin a synthetic "#notag" entry to the top for files with no tags.
  const rows = [];
  if (untagged.length > 0) {
    rows.push({ name: "notag", count: untagged.length, files: untagged, untagged: true });
  }
  rows.push(...entries);

  if (rows.length === 0) {
    const li = document.createElement("li");
    li.className = "links-empty";
    li.textContent = "No tags found";
    list.appendChild(li);
    return;
  }

  rows.forEach((entry) => list.appendChild(renderTagRow(entry)));
}

// ===== UI STATE =====

function restoreUiState(settings) {
  if (settings.sidebarWidth) {
    document.getElementById("sidebar").style.flex = `0 0 ${settings.sidebarWidth}px`;
  }
}

async function saveUiState() {
  if (!isInitialized) return;
  try {
    const sidebarWidth = document.getElementById("sidebar").getBoundingClientRect().width;

    // Synchronize active globals into the active pane object
    saveActivePaneState();

    const savedPanes = panes.map((p) => {
      return {
        id: p.id,
        tabs: p.tabs.map((t) => t.path),
        activeTabPath: p.tabs.find((t) => t.id === p.activeTabId)?.path || null,
      };
    });

    await apiPost("/api/settings", {
      sidebarWidth: sidebarWidth > 0 ? sidebarWidth : null,
      lastOpenFile: currentFilePath,
      openFiles: tabs.map((t) => t.path),
      panes: savedPanes,
      activePaneId,
    });
  } catch (_) {}
}

// ===== CITATIONS =====

const Cite = window.Cite;

// Last-loaded bibliography/CSL source text. The files are still re-read on
// every call (so external changes, e.g. a Zotero re-export, are picked up),
// but the expensive part — new Cite() parsing and CSL engine compilation —
// is skipped when the text is unchanged, which is every tab/pane switch.
const citeSourceCache = { bibPath: null, bibText: null, cslPath: null, cslText: null };

// (Re)load the bibliography and CSL style, then relabel the citations shown
// in the formatted view.
async function loadCitations() {
  await loadBibliography();
  relabelRichTextCitations();
}

async function loadBibliography() {
  if (!currentBibPath || !Cite) {
    citeBibData = null;
    citeTemplateName = null;
    return;
  }
  try {
    const result = await apiFetch(`/api/read-file?path=${encodeURIComponent(currentBibPath)}`);
    const unchanged =
      citeBibData !== null &&
      citeSourceCache.bibPath === currentBibPath &&
      citeSourceCache.bibText === result.content;
    if (!unchanged) {
      const parsed = new Cite(result.content);
      citeBibData = parsed.get();
      citeSourceCache.bibPath = currentBibPath;
      citeSourceCache.bibText = result.content;
    }
  } catch (e) {
    citeBibData = null;
    citeTemplateName = null;
    console.warn("Failed to load bibliography:", e);
    showStatus("Warning: could not load bibliography file");
    return;
  }
  if (!currentCslPath) {
    citeTemplateName = null;
    citeSourceCache.cslPath = null;
    citeSourceCache.cslText = null;
    return;
  }
  try {
    const cslResult = await apiFetch(`/api/read-file?path=${encodeURIComponent(currentCslPath)}`);
    const cslUnchanged =
      citeTemplateName !== null &&
      citeSourceCache.cslPath === currentCslPath &&
      citeSourceCache.cslText === cslResult.content;
    if (!cslUnchanged) {
      // citation-js caches the compiled CSL engine by template name and never
      // invalidates it when the XML changes. Registering under a fresh name
      // each time the XML changes forces a new engine, so changing the CSL
      // file in settings actually takes effect in the preview (instead of
      // reusing the first style loaded this session).
      citeTemplateName = `user-csl-${++cslTemplateCounter}`;
      Cite.plugins.config.get("@csl").templates.add(citeTemplateName, cslResult.content);
      citeSourceCache.cslPath = currentCslPath;
      citeSourceCache.cslText = cslResult.content;
    }
  } catch (e) {
    console.warn("Failed to load CSL style:", e);
    showStatus("Warning: could not load CSL style — using default (APA)");
    citeTemplateName = null;
  }
}

const LOCATOR_TYPES = [
  [/^pp?\.\s*/, "page"],
  [/^chaps?\.\s*/i, "chapter"],
  [/^sec\.\s*/i, "section"],
  [/^fig\.\s*/i, "figure"],
  [/^vol\.\s*/i, "volume"],
  [/^no\.\s*/i, "issue"],
  [/^¶\s*/, "paragraph"],
  [/^§\s*/, "section"],
];

function parseLocator(str) {
  for (const [re, label] of LOCATOR_TYPES) {
    const m = str.match(re);
    if (m) return { label, locator: str.slice(m[0].length).trim() };
  }
  return { label: "page", locator: str.trim() };
}

function parseCitationInner(inner) {
  const citationItems = [];
  for (const segment of inner.split(";")) {
    const s = segment.trim();
    const atIdx = s.indexOf("@");
    if (atIdx === -1) continue;
    const keyMatch = s.slice(atIdx).match(/^@([^\s,;\]]+)/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const prefix = s.slice(0, atIdx).trim();
    const after = s
      .slice(atIdx + 1 + key.length)
      .replace(/^,\s*/, "")
      .trim();
    const item = { id: key };
    if (prefix) item.prefix = prefix + " ";
    if (after) Object.assign(item, parseLocator(after));
    citationItems.push(item);
  }
  return { citationItems, properties: { noteIndex: 0 } };
}

async function processCitations(container) {
  if (!citeBibData || citeBibData.length === 0 || !Cite) return;
  const doc = container.ownerDocument;
  const template = citeTemplateName || "apa";
  const refMap = {};
  citeBibData.forEach((ref) => {
    refMap[ref.id] = ref;
  });
  const allCite = new Cite(citeBibData);
  const CITE_RE = /(\[[^\]]*@[^\]]+\])/;
  const textNodes = [];
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (CITE_RE.test(node.textContent)) textNodes.push(node);
  }
  if (textNodes.length === 0) return;
  const citedKeys = [];
  for (const textNode of textNodes) {
    const parts = textNode.textContent.split(CITE_RE);
    if (parts.length <= 1) continue;
    const fragment = doc.createDocumentFragment();
    for (const part of parts) {
      const m = part.match(/^\[([^\]]*@[^\]]*)\]$/);
      if (!m) {
        fragment.appendChild(doc.createTextNode(part));
        continue;
      }
      const citObj = parseCitationInner(m[1]);
      const validItems = citObj.citationItems.filter((item) => refMap[item.id]);
      const validKeys = validItems.map((item) => item.id);
      validKeys.forEach((k) => {
        if (!citedKeys.includes(k)) citedKeys.push(k);
      });
      const span = doc.createElement("span");
      span.className = validKeys.length > 0 ? "citation-ref" : "citation-ref citation-missing";
      if (validKeys.length > 0) {
        try {
          const entry = { citationItems: validItems, properties: { noteIndex: 0 } };
          span.innerHTML = allCite.format("citation", { format: "html", template, entry });
        } catch {
          span.textContent = citeSimpleInline(validKeys, refMap);
        }
      } else {
        span.textContent = part;
      }
      fragment.appendChild(span);
    }
    textNode.parentNode.replaceChild(fragment, textNode);
  }
  if (citedKeys.length === 0) return;
  try {
    const bibHtml = allCite.format("bibliography", {
      format: "html",
      template,
      entry: citedKeys,
      nosort: true,
    });
    const wrapper = doc.createElement("div");
    wrapper.id = "citation-bibliography";
    wrapper.innerHTML = `<h2>References</h2>${bibHtml}`;
    container.appendChild(wrapper);
  } catch (e) {
    console.warn("Bibliography formatting failed:", e);
  }
}

function citeSimpleInline(keys, refMap) {
  const parts = keys.map((k) => {
    const ref = refMap[k];
    if (!ref) return `@${k}`;
    const auth = ref.author?.[0];
    const year = ref.issued?.["date-parts"]?.[0]?.[0];
    const name = auth?.family || auth?.literal || k;
    return year ? `${name}, ${year}` : name;
  });
  return `(${parts.join("; ")})`;
}

// ===== SETTINGS =====

let settingsBeforeEdit = {
  vaultPath: null,
  userCss: "",
  spellCheck: true,
  numberSections: true,
  autoSave: false,
  bibPath: null,
  cslPath: null,
  pandocRefDocPath: null,
};

async function openSettingsDialog() {
  try {
    await loadAiModels();
  } catch (err) {
    console.error("Failed to load the AI models:", err);
  }
  populateAiModelSelect();

  settingsBeforeEdit = {
    vaultPath: currentVaultPath,
    userCss: currentUserCss,
    spellCheck: currentSpellCheck,
    numberSections: currentNumberSections,
    autoSave: currentAutoSave,
    smartQuotes: currentSmartQuotes,
    bibPath: currentBibPath,
    cslPath: currentCslPath,
    pandocRefDocPath: currentPandocRefDocPath,
  };
  document.getElementById("vault-path-display").textContent = currentVaultPath;
  document.getElementById("css-editor").value = currentUserCss;
  document.getElementById("spell-check-toggle").checked = currentSpellCheck;
  document.getElementById("number-sections-toggle").checked = currentNumberSections;
  document.getElementById("auto-save-toggle").checked = currentAutoSave;
  document.getElementById("smart-quotes-toggle").checked = currentSmartQuotes;
  document.getElementById("bib-path-display").textContent = currentBibPath || "None selected";
  document.getElementById("csl-path-display").textContent =
    currentCslPath || "None selected (defaults to APA)";
  document.getElementById("pandoc-ref-doc-display").textContent =
    currentPandocRefDocPath || "None selected";
  document.getElementById("nickname-input").value = currentUserNickname;
  document.getElementById("document-language-input").value = currentDocumentLanguage;
  initGraphFolderSettings();
  document.getElementById("settings-dialog").showModal();
}

function confirmDialog(message) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "prompt-dialog";
    const label = document.createElement("p");
    label.textContent = message;
    const row = document.createElement("div");
    row.className = "prompt-dialog-buttons";
    const ok = document.createElement("button");
    ok.className = "primary";
    ok.textContent = "Yes";
    const cancel = document.createElement("button");
    cancel.textContent = "No";
    cancel.title = "No (Esc)";
    row.append(cancel, ok);
    dlg.append(label, row);
    document.body.appendChild(dlg);

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve(value);
    };
    ok.addEventListener("click", () => finish(true));
    cancel.addEventListener("click", () => finish(false));
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(false);
    });
    dlg.showModal();
  });
}

async function loadAiModels() {
  const res = await apiFetch("/api/ai-models");
  currentAiModels = res.models || [];
  currentAiModel = res.selected || "";
  aiPresets = res.presets || [];
}

// The Model list: the AI models, then an entry that opens the Add dialog.
function populateAiModelSelect() {
  const select = document.getElementById("ai-model-select");
  select.innerHTML = "";
  if (currentAiModels.length === 0) {
    const none = new Option("No AI model set up yet", "");
    none.disabled = true;
    select.add(none);
  }
  for (const m of currentAiModels) {
    select.add(new Option(`${m.name}: ${m.model}${m.small ? " (small)" : ""}`, m.key));
  }
  select.add(new Option("➕ Add a model…", "__add_new__"));
  const keys = currentAiModels.map((m) => m.key);
  select.value = keys.includes(currentAiModel) ? currentAiModel : keys[0] || "";
  select.dataset.shown = select.value;
  document.getElementById("remove-ai-model-btn").disabled = keys.length === 0;
}

function openAiModelDialog() {
  const select = document.getElementById("ai-model-preset");
  select.innerHTML = "";
  for (const [i, p] of aiPresets.entries()) select.add(new Option(p.name, String(i)));
  select.add(new Option("Other (enter the URL)", ""));
  document.getElementById("ai-model-name").value = "";
  document.getElementById("ai-model-key").value = "";
  applyAiPreset();
  document.getElementById("ai-model-dialog").showModal();
}

function closeAiModelDialog() {
  document.getElementById("ai-model-dialog").close();
}

// Fill in the chosen service's URL, an example model and its usual size.
function applyAiPreset() {
  const p = aiPresets[document.getElementById("ai-model-preset").value];
  document.getElementById("ai-model-url").value = p?.url || "";
  document.getElementById("ai-model-name").placeholder = p ? `e.g. ${p.example}` : "";
  document.getElementById("ai-model-small").checked = !!p?.small;
}

async function saveAiModel() {
  let key;
  try {
    ({ key } = await apiPost("/api/add-ai-model", {
      url: document.getElementById("ai-model-url").value.trim(),
      model: document.getElementById("ai-model-name").value.trim(),
      apiKey: document.getElementById("ai-model-key").value.trim(),
      small: document.getElementById("ai-model-small").checked,
    }));
  } catch (err) {
    alert(apiErrorMessage(err));
    return;
  }
  closeAiModelDialog();
  await loadAiModels();
  // Select the new one; it's used once the settings are saved.
  currentAiModel = key;
  populateAiModelSelect();
  showStatus(`Added ${key}`);
}

async function removeAiModel() {
  const select = document.getElementById("ai-model-select");
  const m = currentAiModels.find((x) => x.key === select.value);
  if (!m) return;
  const name = `${m.name}: ${m.model}`;
  if (!(await confirmDialog(`Remove ${name}${m.apiKey ? ", with its API key" : ""}?`))) return;
  try {
    await apiPost("/api/remove-ai-model", { key: m.key });
  } catch (err) {
    showStatus(apiErrorMessage(err), true);
    return;
  }
  currentAiModels = currentAiModels.filter((x) => x !== m);
  if (currentAiModel === m.key) currentAiModel = "";
  populateAiModelSelect();
  showStatus(`Removed ${name}`);
}

function closeSettingsDialog() {
  document.getElementById("settings-dialog").close();
}

// Initialize graph folder color settings UI
function initGraphFolderSettings() {
  const container = document.getElementById("graph-folder-list");
  container.innerHTML = ""; // Clear existing

  currentGraphFolderColors.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = "graph-folder-row";
    row.style.display = "flex";
    row.style.gap = "8px";
    row.style.marginBottom = "8px";
    row.style.alignItems = "center";

    const folderInput = document.createElement("input");
    folderInput.type = "text";
    folderInput.className = "graph-folder-input settings-input";
    folderInput.value = item.folder || "";
    folderInput.style.flex = "1";
    folderInput.dataset.index = index;

    const colorInput = document.createElement("input");
    colorInput.type = "color";
    colorInput.className = "graph-color-input";
    colorInput.value = item.color || "#52c41a";
    colorInput.style.width = "50px";
    colorInput.style.height = "32px";
    colorInput.style.border = "none";
    colorInput.dataset.index = index;

    const removeBtn = document.createElement("button");
    removeBtn.textContent = "Remove";
    removeBtn.style.padding = "0 12px";
    removeBtn.onclick = () => removeGraphFolder(index);

    // Add change handlers to update settings when inputs change
    folderInput.addEventListener('change', () => {
      currentGraphFolderColors[index].folder = folderInput.value.trim();
      graphFolderColors.splice(0, graphFolderColors.length, ...currentGraphFolderColors);
    });

    colorInput.addEventListener('input', () => {
      currentGraphFolderColors[index].color = colorInput.value;
      graphFolderColors.splice(0, graphFolderColors.length, ...currentGraphFolderColors);
    });

    row.appendChild(folderInput);
    row.appendChild(colorInput);
    row.appendChild(removeBtn);
    container.appendChild(row);
  });

  // Set up add button
  const addBtn = document.querySelector(".add-folder-btn");
  if (addBtn) {
    addBtn.onclick = addGraphFolder;
  }
}

// Add a new folder-color mapping
function addGraphFolder() {
  const folderInput = document.querySelector(".graph-folder-input");
  const colorInput = document.querySelector(".graph-color-input");

  if (!folderInput || !colorInput) return;

  const folder = folderInput.value.trim();
  const color = colorInput.value;

  if (!folder) return; // Don't add empty folders

  // Check if folder already exists
  const exists = currentGraphFolderColors.some(item => item.folder === folder);
  if (exists) {
    alert(`Folder "${folder}" already has a color configured.`);
    return;
  }

  currentGraphFolderColors.push({folder, color});

  // Update graph module
  graphFolderColors.splice(0, graphFolderColors.length, ...currentGraphFolderColors);

  // Reset inputs
  folderInput.value = "";
  colorInput.value = "#52c41a";

  // Refresh UI
  initGraphFolderSettings();
}

// Remove a folder-color mapping
function removeGraphFolder(index) {
  currentGraphFolderColors.splice(index, 1);
  // Update graph module
  graphFolderColors.splice(0, graphFolderColors.length, ...currentGraphFolderColors);
  initGraphFolderSettings();
}

async function saveSettings() {
  try {
    const newCss = document.getElementById("css-editor").value;
    const newSpellCheck = document.getElementById("spell-check-toggle").checked;
    const newNumberSections = document.getElementById("number-sections-toggle").checked;
    const newAutoSave = document.getElementById("auto-save-toggle").checked;
    const newSmartQuotes = document.getElementById("smart-quotes-toggle").checked;
    const displayedPath = document.getElementById("vault-path-display").textContent;
    const newVaultPath = displayedPath !== currentVaultPath ? displayedPath : currentVaultPath;

    const bibDisplay = document.getElementById("bib-path-display").textContent;
    const newBibPath = bibDisplay && bibDisplay !== "None selected" ? bibDisplay : null;
    const cslDisplay = document.getElementById("csl-path-display").textContent;
    const newCslPath = cslDisplay && !cslDisplay.startsWith("None selected") ? cslDisplay : null;
    const pandocRefDocDisplay = document.getElementById("pandoc-ref-doc-display").textContent;
    const newPandocRefDocPath =
      pandocRefDocDisplay && pandocRefDocDisplay !== "None selected" ? pandocRefDocDisplay : null;

    const newNickname = document.getElementById("nickname-input").value.trim();
    const modelValue = document.getElementById("ai-model-select").value;
    const newAiModel = modelValue === "__add_new__" ? "" : modelValue;
    const newDocumentLanguage =
      document.getElementById("document-language-input").value.trim() || "English";

    // Validate vault path
    try {
      await apiFetch(`/api/list-vault?path=${encodeURIComponent(newVaultPath)}`);
    } catch {
      showStatus(`Invalid vault path: ${newVaultPath}`);
      return;
    }

    await apiPost("/api/settings", {
      vaultPath: newVaultPath,
      userCss: newCss,
      spellCheck: newSpellCheck,
      numberSections: newNumberSections,
      useAutoSave: newAutoSave,
      smartQuotes: newSmartQuotes,
      cslJsonPath: newBibPath,
      cslStylePath: newCslPath,
      pandocRefDocPath: newPandocRefDocPath,
      userNickname: newNickname,
      aiModel: newAiModel,
      documentLanguage: newDocumentLanguage,
      graphFolderColors: currentGraphFolderColors,
    });


    currentUserCss = newCss;
    setPreviewStyleUserCss(currentUserCss); // WYSIWYG shares the preview's CSS
    currentSpellCheck = newSpellCheck;
    currentNumberSections = newNumberSections;
    currentAutoSave = newAutoSave;
    currentSmartQuotes = newSmartQuotes;
    currentUserNickname = newNickname;
    currentAiModel = newAiModel;
    currentDocumentLanguage = newDocumentLanguage;
    applySpellCheck();

    const bibChanged = newBibPath !== currentBibPath;
    const cslChanged = newCslPath !== currentCslPath;
    currentBibPath = newBibPath;
    currentCslPath = newCslPath;
    currentPandocRefDocPath = newPandocRefDocPath;
    if (bibChanged || cslChanged) await loadCitations();

    if (newVaultPath !== currentVaultPath) {
      currentVaultPath = newVaultPath;
      currentFilePath = null;
      closeFile();
      await refreshFileTree();
      await buildLinkIndex();
      await checkGitRepo();
      showStatus(`Vault changed to: ${newVaultPath}`);
    } else {
      updateDocumentStats(); // heading numbering may have changed
      showStatus("Settings saved");
    }
    closeSettingsDialog();
  } catch (error) {
    showStatus(`Error: ${error.message || error}`);
  }
}

function cancelSettings() {
  document.getElementById("vault-path-display").textContent = settingsBeforeEdit.vaultPath;
  document.getElementById("css-editor").value = settingsBeforeEdit.userCss;
  document.getElementById("spell-check-toggle").checked = settingsBeforeEdit.spellCheck;
  document.getElementById("number-sections-toggle").checked = settingsBeforeEdit.numberSections;
  document.getElementById("auto-save-toggle").checked = settingsBeforeEdit.autoSave;
  document.getElementById("smart-quotes-toggle").checked = settingsBeforeEdit.smartQuotes;

  document.getElementById("bib-path-display").textContent =
    settingsBeforeEdit.bibPath || "None selected";
  document.getElementById("csl-path-display").textContent =
    settingsBeforeEdit.cslPath || "None selected (defaults to APA)";
  closeSettingsDialog();
}

// ===== SUGGEST TAGS =====

// Tags from the vault's existing ones, suggested by the AI model: it is shown
// the most similar notes that have tags (found by server/mdsearch.py), and
// picks from those. Suggestions appear in the suggestion panel, per note,
// with the similar notes behind each tag.

// Suggest tags for the open document (including unsaved edits).
async function runSuggestTags() {
  if (!currentFilePath) {
    showStatus("Open a file to suggest tags", true);
    return;
  }
  if (activeRichHandle()) flushRichText();
  const text = document.getElementById("editor").value;
  if (!text.trim()) {
    showStatus("Nothing to analyse", true);
    return;
  }
  await runTagSuggestions(
    { path: currentFilePath, text },
    `${fileStem(currentFilePath)}: tags from similar notes`,
  );
}

// Suggest tags for each of `paths` (the untagged notes), shown as they come.
async function runSuggestTagsForNotes(paths) {
  if (!paths.length) return;
  await runTagSuggestions(
    { paths },
    `${paths.length} untagged note${paths.length === 1 ? "" : "s"}: tags from similar notes`,
  );
}

async function runTagSuggestions(request, scope) {
  openSuggestionPanel({ mode: "tags", title: "Suggested tags", scope, loading: "Starting…" });
  const loading = document.getElementById("proofread-loading");
  const list = document.getElementById("proofread-list");
  let id;
  try {
    ({ id } = await apiPost("/api/suggest-tags", { vault_path: currentVaultPath, ...request }));
  } catch (err) {
    showSuggestionPanelError(err);
    return;
  }
  let shown = 0;
  for (;;) {
    let job;
    try {
      job = await apiFetch("/api/ai-status");
    } catch (err) {
      showSuggestionPanelError(err);
      return;
    }
    // Stop showing results once the panel is closed or used for something else.
    if (job.id !== id || suggestionPanelMode !== "tags") return;
    if (job.state === "error") {
      showSuggestionPanelError(new Error(job.error));
      return;
    }
    for (const result of job.results.slice(shown)) {
      list.appendChild(buildTagSuggestionItem(result, request.path));
      document.getElementById("proofread-suggestions").style.display = "";
    }
    shown = job.results.length;
    if (job.state !== "running") break;
    loading.innerHTML = `<p>${escapeHtml(job.status || "Working…")}</p>`;
    await new Promise((r) => setTimeout(r, 500));
  }
  showSuggestionPanelList("No tags suggested.");
}

function fileStem(path) {
  return path.split("/").pop().replace(/\.md$/i, "");
}

// One note's suggestions: its tags (toggle to leave one out), the similar
// notes behind each, and an Add button.
function buildTagSuggestionItem(result, openPath) {
  const path = result.path || openPath;
  const li = document.createElement("li");
  li.className = "tag-suggestion";
  if (!openPath) {
    const title = document.createElement("a");
    title.href = "#";
    title.className = "tag-suggestion-note";
    title.textContent = fileStem(path);
    title.title = path;
    title.addEventListener("click", (e) => {
      e.preventDefault();
      loadFile(path);
    });
    li.appendChild(title);
  }
  if (!result.tags.length) {
    const none = document.createElement("div");
    none.className = "tag-suggestion-why";
    none.textContent = "No fitting tags found.";
    li.appendChild(none);
    return li;
  }
  const chips = document.createElement("div");
  for (const tag of result.tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-suggestion-chip selected";
    chip.textContent = `#${tag}`;
    chip.dataset.tag = tag;
    chip.title = "Click to leave this tag out";
    chip.addEventListener("click", () => chip.classList.toggle("selected"));
    chips.appendChild(chip);
  }
  li.appendChild(chips);
  for (const tag of result.tags) {
    const notes = result.evidence[tag] || [];
    if (!notes.length) continue;
    const why = document.createElement("div");
    why.className = "tag-suggestion-why";
    why.textContent = `#${tag} is also on ${notes.map(fileStem).join(", ")}`;
    li.appendChild(why);
  }
  const actions = document.createElement("div");
  actions.className = "proofread-actions";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "proofread-apply";
  add.textContent = "Add";
  add.addEventListener("click", async () => {
    const tags = [...chips.querySelectorAll(".selected")].map((c) => c.dataset.tag);
    if (!tags.length) return;
    add.disabled = true;
    try {
      if (await addTagsToNote(path, tags)) {
        add.textContent = "Added ✓";
        li.classList.add("applied");
        return;
      }
    } catch (err) {
      showStatus(`Adding tags failed: ${apiErrorMessage(err)}`, true);
    }
    add.disabled = false;
  });
  actions.appendChild(add);
  li.appendChild(actions);
  return li;
}

// Append #tags on a line of their own at the end of a note: through the
// editor (undoable) for the open document, else in the file itself. False
// (with a message) for a note open in another tab, whose unsaved text the
// file write would overwrite.
async function addTagsToNote(path, tags) {
  const line = tags.map((t) => `#${t}`).join(" ");
  const withTags = (text) =>
    text + (!text || text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n") + line + "\n";
  if (path === currentFilePath) {
    const editor = document.getElementById("editor");
    if (activeRichHandle()) flushRichText();
    const end = editor.value.length;
    editorReplace(editor, end, end, withTags(editor.value).slice(end));
    showStatus(`Added ${line}`);
    return true;
  }
  if (panes.some((p) => p.tabs.some((t) => t.path === path))) {
    showStatus(`${fileStem(path)} is open in a tab: add its tags there, or close the tab first`, true);
    return false;
  }
  const { content } = await apiFetch(`/api/read-file?path=${encodeURIComponent(path)}`);
  await queueWriteFile(path, withTags(content));
  showStatus(`Added ${line} to ${fileStem(path)}`);
  buildLinkIndex();
  return true;
}

// ===== PROOFREADING =====

// The shared suggestion panel (Proofread, Translate, Find in Zotero): show it for
// `mode` with a loading message, emptied of a previous run's results.
function openSuggestionPanel({ mode, title, scope, loading }) {
  const panel = document.getElementById("proofread-panel");
  // Sync panel width to the sidebar (which may have been resized).
  panel.style.width = document.getElementById("sidebar").offsetWidth + "px";
  suggestionPanelMode = mode;
  document.querySelector("#proofread-panel h3").textContent = title;
  document.getElementById("proofread-scope").textContent = scope;
  const loadingEl = document.getElementById("proofread-loading");
  loadingEl.innerHTML = `<p>${escapeHtml(loading)}</p>`;
  loadingEl.style.display = "";
  document.getElementById("proofread-suggestions").style.display = "none";
  document.getElementById("insert-translation-btn").style.display = "none";
  document.getElementById("proofread-list").innerHTML = "";
  panel.style.display = "";
}

// Show the panel's results list, with `emptyText` if it has no items.
function showSuggestionPanelList(emptyText) {
  const list = document.getElementById("proofread-list");
  if (!list.children.length) {
    const li = document.createElement("li");
    li.className = "proofread-empty";
    li.textContent = emptyText;
    list.appendChild(li);
  }
  document.getElementById("proofread-loading").style.display = "none";
  document.getElementById("proofread-suggestions").style.display = "";
}

function showSuggestionPanelError(err) {
  document.getElementById("proofread-loading").innerHTML =
    `<p class="proofread-error">${escapeHtml(apiErrorMessage(err))}</p>`;
}

// Await `request` (Proofread or Translate), meanwhile showing its progress in
// the panel: which paragraph a small model is at, and how much it has written.
async function withAiProgress(request, verb) {
  const mode = suggestionPanelMode;
  const loading = document.getElementById("proofread-loading");
  let waiting = true;
  (async () => {
    while (waiting) {
      await new Promise((r) => setTimeout(r, 700));
      const job = await apiFetch("/api/ai-status").catch(() => null);
      if (!waiting || suggestionPanelMode !== mode) return;
      if (job?.kind === mode && job.state === "running") {
        const step = job.step ? `${job.step}, ` : "";
        const written = job.answer ? ` (${job.answer.length} characters so far)` : "";
        loading.innerHTML = `<p>${escapeHtml(`${verb} (${step}${job.status})${written}`)}</p>`;
      }
    }
  })();
  try {
    return await request;
  } finally {
    waiting = false;
  }
}

// The text Proofread or Translate works on: the selection or the whole
// document, which becomes proofreadRange. Null (with a message) if there is
// nothing to `verb`.
function actionText(verb) {
  if (!currentFilePath) {
    showStatus(`Open a file to ${verb}`, true);
    return null;
  }
  const sel = getActionSelection();
  if (!sel) return null; // a selection that can't be found: the user was told
  const { isSelection, start, end } = sel;
  const text = document.getElementById("editor").value.slice(start, end);
  if (!text.trim()) {
    showStatus(`Nothing to ${verb}`, true);
    return null;
  }
  proofreadRange = { start, end };
  return { text, isSelection, start, end };
}

// Proofread the selection (or whole document). One request returns language
// corrections, passive-voice warnings and PEE paragraph-structure notes (see
// src/PROOFREAD_SYSTEM.md), shown together in text order. Each item is
// clickable and highlights its source passage in the editor.
async function runProofread() {
  const action = actionText("proofread");
  if (!action) return;
  const { text, isSelection } = action;
  openSuggestionPanel({
    mode: "proofread",
    title: "Suggestions",
    scope: `${isSelection ? "Selected text" : "Whole document"} (${text.length} chars)`,
    loading: "Proofreading…",
  });
  try {
    const res = await withAiProgress(apiPost("/api/proofread", { text }), "Proofreading");
    const list = document.getElementById("proofread-list");
    for (const item of sortByPositionInText(res.suggestions)) {
      list.appendChild(buildSuggestionItem(item));
    }
    showSuggestionPanelList("No suggestions found — excellent work!");
  } catch (err) {
    showSuggestionPanelError(err);
  }
}

// Translate the selection (or whole document) into the document language and
// show the results in the proofread panel. Reuses the proofread suggestion
// machinery: each returned item is an Apply-able original → translation pair.
async function runTranslate() {
  const action = actionText("translate");
  if (!action) return;
  const { text, isSelection } = action;
  const targetLang = currentDocumentLanguage || "English";
  openSuggestionPanel({
    mode: "translate",
    title: "Translation",
    scope: `${isSelection ? "Selected text" : "Whole document"} → ${targetLang} (${text.length} chars)`,
    loading: `Translating to ${targetLang}…`,
  });
  try {
    const res = await withAiProgress(
      apiPost("/api/translate", { text, target_lang: targetLang }),
      "Translating",
    );
    const list = document.getElementById("proofread-list");
    for (const item of res.suggestions) list.appendChild(buildSuggestionItem(item));
    if (res.suggestions.length) {
      document.getElementById("insert-translation-btn").style.display = "";
    }
    showSuggestionPanelList(`Nothing to translate — the text is already in ${targetLang}.`);
  } catch (err) {
    showSuggestionPanelError(err);
  }
}

// Proofread items come back grouped loosely by kind; list them in the order
// their passages appear in the text (unlocatable ones last).
function sortByPositionInText(items) {
  const pos = (item) => findProofreadSnippetRange(item.original)?.start ?? Infinity;
  return items
    .map((item) => ({ item, at: pos(item) }))
    .sort((a, b) => a.at - b.at)
    .map((x) => x.item);
}

// Labels for the kinds of proofread findings (translate items have no type).
const PROOFREAD_TYPE_LABELS = {
  correction: "Language",
  passive: "Passive voice",
  structure: "Structure (PEE)",
};

// ===== FIND IN ZOTERO (semantic search through the Zotero MCP server) =====

// Where Cite inserts: the searched sentence without its closing punctuation
// (which is where the citation goes, so the anchor survives inserting it).
// Kept as text + offset so it can be found again after other edits.
let zotseekAnchor = null; // { text, start }

// Strip citations, footnotes and Markdown markup so only the prose is searched.
function zotseekQueryText(text) {
  return text
    .replace(/\^\[[^\]]*\]/g, " ") // inline footnotes
    .replace(/\[\^[^\]]*\]/g, " ") // footnote references
    .replace(/\[@[^\]]*\]/g, " ") // citations
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\[\[([^\]|]*)(\|[^\]]*)?\]\]/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_=~^#>`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function runZotSeek() {
  if (!currentFilePath) {
    showStatus("Open a document first", true);
    return;
  }
  const editor = document.getElementById("editor");
  const sel = getActionSelection();
  if (!sel) return; // a selection that can't be found: the user was told
  const selected = editor.value.slice(sel.start, sel.end);
  const query = sel.isSelection ? zotseekQueryText(selected) : "";
  if (!query) {
    showStatus("Select a sentence to find sources for it in Zotero", true);
    return;
  }
  zotseekAnchor = { text: selected.replace(/[\s.,;:!?]+$/, ""), start: sel.start };
  openSuggestionPanel({
    mode: "zotseek",
    title: "Find in Zotero",
    scope: `Sources for: “${query.length > 80 ? query.slice(0, 80) + "…" : query}”`,
    loading: "Searching your Zotero library…",
  });
  try {
    const res = await apiPost("/api/zotero-search", { query });
    if (res.warning) showStatus(res.warning, true);
    const list = document.getElementById("proofread-list");
    for (const r of res.results) list.appendChild(buildZotSeekItem(r));
    showSuggestionPanelList("No matching sources found in your Zotero library.");
  } catch (err) {
    showSuggestionPanelError(err);
  }
}

// `cite(citekey)` inserts the citation and returns true if it did: after the
// searched sentence (Find in Zotero action) or at the cursor (Search panel).
function buildZotSeekItem(r, cite = insertZotSeekCitation) {
  const li = document.createElement("li");
  li.className = "zotseek-item";
  const who = [r.authors, r.year].filter(Boolean).join(" ");
  // Relevance from the Zotero MCP server's semantic search (1 − distance between
  // the embeddings): only meaningful relative to the other results.
  const rel = typeof r.similarity === "number" ? r.similarity : null;
  const score =
    rel === null
      ? ""
      : `<div class="zotseek-score" title="How close in meaning the passage is to your text: higher is closer. The results are ordered by it; the number itself only means something compared with the other results.">relevance ${rel.toFixed(2)}</div>`;
  const snippet = r.snippet.length > 300 ? r.snippet.slice(0, 300) + "…" : r.snippet;
  li.innerHTML =
    `<div class="zotseek-title">${escapeHtml(r.title || "(untitled)")}</div>` +
    `<div class="zotseek-meta">${escapeHtml(who)}` +
    (r.citekey ? ` · <code>@${escapeHtml(r.citekey)}</code>` : "") +
    `</div>` +
    score +
    (snippet
      ? `<div class="zotseek-snippet">${escapeHtml(snippet)}` +
        (r.page ? ` <span class="zotseek-page">(PDF p. ${r.page})</span>` : "") +
        `</div>`
      : "") +
    `<div class="proofread-actions">` +
    `<button type="button" class="proofread-apply zs-cite"${r.citekey ? "" : " disabled title='No Better BibTeX citation key'"}>Cite</button>` +
    (r.selectUrl ? ` <button type="button" class="proofread-apply zs-open">Zotero Item</button>` : "") +
    `</div>`;
  li.querySelector(".zs-cite").addEventListener("click", (e) => {
    if (cite(r.citekey)) e.target.textContent = "Cited ✓";
  });
  li.querySelector(".zs-open")?.addEventListener("click", () => openExternalUrl(r.selectUrl));
  return li;
}

// Insert [@key] after the searched sentence, before its closing punctuation
// ("… in 1291 [@key]."). If a citation already sits there, add the key to it
// ("[@a; @key]") so citing several sources builds one citation.
function insertZotSeekCitation(citekey) {
  const editor = document.getElementById("editor");
  const value = editor.value;
  const a = zotseekAnchor;
  let start = -1;
  if (a) {
    if (value.slice(a.start, a.start + a.text.length) === a.text) {
      start = a.start;
    } else {
      // The document was edited: use the occurrence nearest the old position.
      let best = -1;
      for (let i = value.indexOf(a.text); i !== -1; i = value.indexOf(a.text, i + 1)) {
        if (best === -1 || Math.abs(i - a.start) < Math.abs(best - a.start)) best = i;
      }
      start = best;
    }
  }
  if (start === -1) {
    showStatus("Couldn't find the selected sentence any more", true);
    return false;
  }
  a.start = start;
  // Insertion point: end of the sentence, or before a citation it ends with.
  const ownCitation = a.text.match(/ ?\[@[^\]]*\]$/);
  const pos = start + a.text.length - (ownCitation ? ownCitation[0].length : 0);
  const existing = value.slice(pos).match(/^ ?\[(@[^\]]*)\]/);
  if (existing) {
    if (existing[1].split(/;\s*/).some((c) => c.trim().split(/[\s,]/)[0] === `@${citekey}`)) {
      showStatus(`@${citekey} is already cited here`);
      return true;
    }
    const close = pos + existing[0].length - 1; // the "]"
    editorReplace(editor, close, close, `; @${citekey}`);
  } else {
    editorReplace(editor, pos, pos, ` [@${citekey}]`);
  }
  showStatus(`Cited @${citekey}`);
  return true;
}

// Insert [@key] at the editor's cursor (Cite in the Search panel's Zotero results).
function insertCitationAtCursor(citekey) {
  if (!currentFilePath) {
    showStatus("Open a document first", true);
    return false;
  }
  const editor = document.getElementById("editor");
  const { selectionStart: start, selectionEnd: end } = editor;
  const space = start > 0 && !/\s/.test(editor.value[start - 1]) ? " " : "";
  editorReplace(editor, start, end, `${space}[@${citekey}]`);
  showStatus(`Cited @${citekey}`);
  return true;
}

// Build a clickable suggestion <li> from a structured proofread item. The exact
// source passage and its replacement are stashed in the dataset so a click can
// locate it (highlight) and the Apply button can swap it in.
function buildSuggestionItem(item) {
  const li = document.createElement("li");
  li.className = "proofread-item";
  const label = PROOFREAD_TYPE_LABELS[item.type];
  if (label) li.classList.add(`proofread-type-${item.type}`);
  // Passive-voice and structure findings with an empty suggestion are warnings
  // only: there is nothing to apply. (An empty correction is a deletion.)
  const isWarning = (item.type === "passive" || item.type === "structure") && !item.suggestion;
  if (item.original) li.dataset.original = item.original;
  if (item.suggestion != null && !isWarning) li.dataset.suggestion = item.suggestion;
  const comment = item.comment || item.suggestion || "";
  let html = label ? `<span class="proofread-type">${label}</span>` : "";
  html += `<div class="proofread-comment">${escapeHtml(comment)}</div>`;
  if (isWarning && item.original) {
    // Just show which passage it's about (for structure: the paragraph opening).
    const quote = item.type === "structure" ? `${item.original}…` : item.original;
    html += `<div class="proofread-change"><span class="proofread-quote">${escapeHtml(quote)}</span></div>`;
  } else if (item.original || item.suggestion) {
    html +=
      `<div class="proofread-change">` +
      `<span class="proofread-original">${escapeHtml(item.original || "")}</span>` +
      ` → <span class="proofread-suggestion">${escapeHtml(item.suggestion || "")}</span>` +
      `</div>`;
  }
  // Apply button — replaces the original passage with the suggestion. Only shown
  // when there's an actual change to make.
  if (!isWarning && item.original && item.suggestion != null && item.suggestion !== item.original) {
    html +=
      `<div class="proofread-actions">` +
      `<button type="button" class="proofread-apply">Apply</button>` +
      `</div>`;
  }
  li.innerHTML = html;
  return li;
}

// Locate a proofread snippet in the editor, returning a {start, end} range in
// full-document offsets, or null if not found. Searches only within the region
// that was proofread (proofreadRange) so offsets map back correctly.
function findProofreadSnippetRange(snippet) {
  if (!snippet) return null;
  const editor = document.getElementById("editor");
  const range = proofreadRange || { start: 0, end: editor.value.length };
  const haystack = editor.value.slice(range.start, range.end);

  let idx = haystack.indexOf(snippet);
  let len = snippet.length;
  if (idx === -1) {
    // Fall back to a whitespace-normalised, case-insensitive match: collapse
    // runs of whitespace in both sides and map the hit back to a real range.
    const norm = (s) => s.replace(/\s+/g, " ");
    const normHay = norm(haystack).toLowerCase();
    const normSnip = norm(snippet).trim().toLowerCase();
    const ni = normSnip ? normHay.indexOf(normSnip) : -1;
    if (ni !== -1) {
      // Walk the original text counting normalised characters to recover offsets.
      const map = mapNormalizedToOriginal(haystack);
      idx = map[ni] ?? -1;
      const endNorm = ni + normSnip.length - 1;
      const endOrig = map[endNorm] ?? -1;
      if (idx !== -1 && endOrig !== -1) len = endOrig - idx + 1;
    }
  }
  if (idx === -1) return null;
  return { start: range.start + idx, end: range.start + idx + len };
}

// Select and scroll to a passage in the editor.
function highlightProofreadSnippet(snippet, li) {
  const r = findProofreadSnippetRange(snippet);
  if (!r) {
    showStatus("Couldn't locate that passage in the editor", true);
    return;
  }
  const handle = activeRichHandle();
  if (handle) {
    // The passage as shown: its text without Markdown, longest exact piece.
    const shown = stripMarkdown(snippet.replace(/\^\[[^\]]*\]/g, "")).replace(/[=^~]/g, "");
    const hit = handle.findText(shown)[0] || handle.findText(shown.slice(0, 40))[0];
    if (hit) {
      handle.focus();
      handle.selectRange(hit.from, hit.to);
    }
  } else {
    const editor = document.getElementById("editor");
    editor.focus();
    editor.setSelectionRange(r.start, r.end);
    editor.scrollTop = editor.scrollHeight * (r.start / Math.max(1, editor.value.length));
  }

  // Mark the clicked item active for visual feedback.
  document
    .querySelectorAll("#proofread-list li.active")
    .forEach((el) => el.classList.remove("active"));
  if (li) li.classList.add("active");
}

// Replace the original passage with the suggested text in the editor. The user
// triggers this explicitly via the Apply button, so they stay in control.
function applyProofreadSuggestion(li) {
  const original = li.dataset.original;
  const suggestion = li.dataset.suggestion;
  if (original == null || suggestion == null) return;
  const r = findProofreadSnippetRange(original);
  if (!r) {
    showStatus("Couldn't locate that passage in the editor", true);
    return;
  }
  const editor = document.getElementById("editor");
  editorReplace(editor, r.start, r.end, suggestion);
  // The document length changed; shift the proofread window's end so later
  // lookups still search the right region.
  if (proofreadRange) proofreadRange.end += suggestion.length - (r.end - r.start);
  // Keep the new text selected and visible.
  editor.setSelectionRange(r.start, r.start + suggestion.length);
  editor.scrollTop = editor.scrollHeight * (r.start / Math.max(1, editor.value.length));

  // A translation replaces the whole passage in one go, so close the panel once
  // one is applied. Proofreading leaves it open to work through the rest.
  if (suggestionPanelMode === "translate") {
    closeProofreadPanel();
    return;
  }

  // Mark this suggestion as applied so it's clearly done and can't double-apply.
  li.classList.add("applied");
  li.classList.remove("active");
  const btn = li.querySelector(".proofread-apply");
  if (btn) {
    btn.textContent = "Applied";
    btn.disabled = true;
  }
}

// Insert the full translation (all suggestion segments joined into one block)
// directly under the translated selection, surrounded by a blank line on
// each side, leaving the original text untouched.
function insertTranslationBelow() {
  const parts = [];
  document.querySelectorAll("#proofread-list li[data-suggestion]").forEach((li) => {
    parts.push(li.dataset.suggestion);
  });
  const translated = parts.join("\n\n");
  if (!translated) return;

  const editor = document.getElementById("editor");
  const range = proofreadRange || { start: editor.selectionEnd, end: editor.selectionEnd };
  // Drop any newlines the document already had right after the selection, so
  // inserting our own leading/trailing blank line can't stack into two.
  const afterMatch = editor.value.slice(range.end).match(/^\n+/);
  const existingNewlines = afterMatch ? afterMatch[0].length : 0;
  const insertText = `\n\n${translated}\n\n`;
  editorReplace(editor, range.end, range.end + existingNewlines, insertText);

  const insertStart = range.end + 2; // past the leading blank line
  editor.setSelectionRange(insertStart, insertStart + translated.length);
  editor.scrollTop = editor.scrollHeight * (insertStart / Math.max(1, editor.value.length));

  closeProofreadPanel();
  showStatus("Translation inserted below");
}

// Build an index mapping each character position in the whitespace-normalised
// form of `text` back to its position in the original string.
function mapNormalizedToOriginal(text) {
  const map = [];
  let prevSpace = false;
  for (let i = 0; i < text.length; i++) {
    const isSpace = /\s/.test(text[i]);
    if (isSpace) {
      if (prevSpace) continue; // collapsed run — skip
      map.push(i);
      prevSpace = true;
    } else {
      map.push(i);
      prevSpace = false;
    }
  }
  return map;
}

function closeProofreadPanel() {
  document.getElementById("proofread-panel").style.display = "none";
  proofreadRange = null;
}

function syncProofreadPanelWidth() {
  const panel = document.getElementById("proofread-panel");
  if (panel.style.display !== "none") {
    const sidebar = document.getElementById("sidebar");
    panel.style.width = sidebar.offsetWidth + "px";
  }
}

// Sync panel width whenever the window resizes (catches sidebar resize too).
window.addEventListener("resize", syncProofreadPanelWidth);
window.addEventListener("resize", scheduleCommentGutterRender);

async function exportToWord() {
  if (!currentFilePath) {
    showStatus("No file open");
    return;
  }
  if (!currentBibPath || !currentCslPath) {
    showStatus("Bibliography or CSL style not configured in settings");
    return;
  }

  try {
    const content = getEditorContent();
    if (!content.trim()) {
      showStatus("Document is empty");
      return;
    }

    showStatus("Exporting to Word...");
    // Use fetch directly for binary response (apiPost returns JSON)
    const response = await fetch("/api/export-docx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: content, file_path: currentFilePath }),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || "Export failed");
    }

    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const fileName = currentFilePath.split("/").pop().replace(/\.md$/, ".docx");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    showStatus("Document exported successfully");
  } catch (error) {
    showStatus(`Export failed: ${error.message || error}`);
    console.error("Export error:", error);
  }
}

async function pickVaultFolder() {
  try {
    const result = await apiPost("/api/pick-folder", { prompt: "Select new vault folder" });
    if (!result.path) return;
    try {
      await apiFetch(`/api/list-vault?path=${encodeURIComponent(result.path)}`);
      document.getElementById("vault-path-display").textContent = result.path;
      showStatus("Vault path updated (click Save to confirm)");
    } catch {
      showStatus(`Cannot access folder: ${result.path}`);
    }
  } catch (error) {
    showStatus(`Error: ${error.message || error}`);
  }
}

// ===== GIT AUTO-SYNC =====

// Detect whether the current vault is a git repo and (re)arm the periodic
// commit timer. Called at startup and whenever the vault changes.
async function checkGitRepo() {
  if (gitAutoCommitTimer) {
    clearInterval(gitAutoCommitTimer);
    gitAutoCommitTimer = null;
  }
  vaultIsGitRepo = false;
  gitAuthErrorShown = false;
  try {
    const info = await apiFetch("/api/git-info");
    vaultIsGitRepo = !!info.is_repo;
  } catch {
    vaultIsGitRepo = false;
  }
  if (vaultIsGitRepo) {
    // Commit any changes once an hour as well as on focus loss.
    gitAutoCommitTimer = setInterval(maybeGitCommit, 60 * 60 * 1000);
  }
}

// When the editor loses focus, persist any pending edit first, then commit so
// the just-finished change is captured per "commit when a file loses focus".
async function onEditorBlurCommit() {
  if (!vaultIsGitRepo) return;
  if (isDirty) {
    clearTimeout(autoSaveDebounceTimer);
    await saveCurrentFile();
  }
  maybeGitCommit();
}

// Commit + push all vault changes. Safe to call freely: it no-ops when the
// vault isn't a repo, nothing changed, or a commit is already running.
async function maybeGitCommit() {
  if (!vaultIsGitRepo || gitCommitInFlight) return;
  gitCommitInFlight = true;
  try {
    const res = await apiPost("/api/git-commit", {});
    handleGitResult(res);
  } catch (err) {
    console.warn("Git commit failed:", err);
  } finally {
    gitCommitInFlight = false;
  }
}

// Act on a git result returned by /api/git-commit or by rename/move endpoints.
function handleGitResult(res) {
  if (!res || !res.is_repo) return;
  if (res.committed && res.pushed) {
    showStatus(`Git: ${res.message || "changes pushed"}`);
  } else if (res.committed && res.needs_auth) {
    promptGitAuth(res.error);
  } else if (res.committed && res.reason === "no-remote") {
    showStatus("Git: committed locally (no remote configured)");
  }
}

// Push failed — almost always missing credentials. Tell the user to fix it in a
// terminal, but only once per session so we don't nag on every commit.
function promptGitAuth(error) {
  console.warn("Git push failed:", error);
  if (gitAuthErrorShown) return;
  gitAuthErrorShown = true;
  showStatus(
    "Git push failed — set up your remote/credentials in a terminal (try `git push`).",
    true,
  );
}

async function pickFileForSetting(displayId, extensions, title) {
  try {
    const result = await apiPost("/api/pick-file", { extensions, prompt: title });
    if (result.path) document.getElementById(displayId).textContent = result.path;
  } catch (error) {
    showStatus(`Error: ${error.message || error}`);
  }
}

// ===== EDITOR SEARCH AND REPLACE =====

let editorSearchMatches = [];
let editorSearchIndex = -1;

function openEditorSearch() {
  const panel = document.getElementById("editor-search-panel");
  panel.style.display = "";
  document.getElementById("editor-search-input").focus();
  document.getElementById("editor-search-input").select();
}

function closeEditorSearch() {
  document.getElementById("editor-search-panel").style.display = "none";
  editorSearchMatches = [];
  editorSearchIndex = -1;
  const handle = activeRichHandle();
  if (handle) handle.focus();
  else document.getElementById("editor").focus();
}

function toggleEditorReplace() {
  const row = document.getElementById("editor-replace-row");
  const replaceBtn = document.getElementById("editor-search-replace-btn");
  const replaceAllBtn = document.getElementById("editor-search-replace-all-btn");
  const isHidden = row.style.display === "none";
  row.style.display = isHidden ? "" : "none";
  replaceBtn.style.display = isHidden ? "" : "none";
  replaceAllBtn.style.display = isHidden ? "" : "none";
  if (isHidden) document.getElementById("editor-replace-input").focus();
}

function updateEditorSearchResults() {
  const query = document.getElementById("editor-search-input").value;
  const editor = document.getElementById("editor");
  const text = editor.value;

  if (!query.trim()) {
    editorSearchMatches = [];
    editorSearchIndex = -1;
    document.getElementById("editor-search-count").textContent = "0/0";
    return;
  }

  // The formatted view searches the text as shown ({ from, to } ranges there).
  const handle = activeRichHandle();
  if (handle) {
    editorSearchMatches = handle.findText(query);
    editorSearchIndex = editorSearchMatches.length > 0 ? 0 : -1;
    updateEditorSearchDisplay();
    return;
  }

  editorSearchMatches = [];
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let pos = 0;
  while ((pos = lowerText.indexOf(lowerQuery, pos)) !== -1) {
    editorSearchMatches.push({ start: pos, end: pos + query.length });
    pos += 1;
  }

  editorSearchIndex = editorSearchMatches.length > 0 ? 0 : -1;
  updateEditorSearchDisplay();
}

function updateEditorSearchDisplay() {
  const editor = document.getElementById("editor");
  const count = editorSearchMatches.length;
  const currentNum = editorSearchIndex >= 0 ? editorSearchIndex + 1 : 0;
  document.getElementById("editor-search-count").textContent = `${currentNum}/${count}`;

  if (editorSearchIndex >= 0 && editorSearchMatches[editorSearchIndex]) {
    const match = editorSearchMatches[editorSearchIndex];
    const handle = activeRichHandle();
    if (handle) {
      handle.focus();
      handle.selectRange(match.from, match.to);
      return;
    }
    editor.setSelectionRange(match.start, match.end);
    editor.focus();
    editor.scrollTop = editor.scrollHeight * (match.start / editor.value.length);
  }
}

function editorSearchNext() {
  if (editorSearchMatches.length === 0) return;
  editorSearchIndex = (editorSearchIndex + 1) % editorSearchMatches.length;
  updateEditorSearchDisplay();
}

function editorSearchPrevious() {
  if (editorSearchMatches.length === 0) return;
  editorSearchIndex =
    (editorSearchIndex - 1 + editorSearchMatches.length) % editorSearchMatches.length;
  updateEditorSearchDisplay();
}

function handleEditorSearchKeydown(e) {
  if (e.key === "Enter") {
    e.preventDefault();
    // First time: perform the search. Subsequent times: navigate.
    if (
      editorSearchMatches.length === 0 &&
      document.getElementById("editor-search-input").value.trim()
    ) {
      updateEditorSearchResults();
    } else if (e.shiftKey) {
      editorSearchPrevious();
    } else {
      editorSearchNext();
    }
  } else if (e.key === "Escape") {
    closeEditorSearch();
  }
}

function editorReplaceCurrent() {
  if (editorSearchIndex < 0 || !editorSearchMatches[editorSearchIndex]) return;
  const editor = document.getElementById("editor");
  const replace = document.getElementById("editor-replace-input").value;
  const match = editorSearchMatches[editorSearchIndex];
  const handle = activeRichHandle();
  if (handle) {
    handle.replaceRanges([match], replace); // undoable with ⌘Z there
    updateEditorSearchResults();
    return;
  }

  snapshotForUndo();
  const newText = editor.value.slice(0, match.start) + replace + editor.value.slice(match.end);
  setEditorContent(newText);

  updateEditorSearchResults();
  isDirty = true;
  const tab = getActiveTab();
  if (tab) tab.edited = true;
  updateDocumentStats();
}

function editorReplaceAll() {
  if (editorSearchMatches.length === 0) return;
  const editor = document.getElementById("editor");
  const replace = document.getElementById("editor-replace-input").value;
  const handle = activeRichHandle();
  if (handle) {
    const count = editorSearchMatches.length;
    handle.replaceRanges(editorSearchMatches, replace);
    updateEditorSearchResults();
    showStatus(`Replaced ${count} occurrence(s)`);
    return;
  }

  snapshotForUndo();
  let newText = editor.value;
  for (let i = editorSearchMatches.length - 1; i >= 0; i--) {
    const match = editorSearchMatches[i];
    newText = newText.slice(0, match.start) + replace + newText.slice(match.end);
  }
  setEditorContent(newText);
  updateEditorSearchResults();
  isDirty = true;
  const tab = getActiveTab();
  if (tab) tab.edited = true;
  updateDocumentStats();
  showStatus(`Replaced ${editorSearchMatches.length} occurrence(s)`);
}

// ===== UI HELPERS =====

// Ctrl/Cmd-click in the Markdown view: open the link under the click — a
// [[wikilink]], a [text](url) link (anywhere on it, also its text), an
// <autolink> or a bare URL. The click has already moved the caret, so
// editor.selectionStart marks where the user clicked. (On macOS Ctrl-click is
// intercepted by the OS as a right-click, so Cmd-click is the reliable
// gesture there.)
function onEditorModifierClick(e) {
  if (!(e.ctrlKey || e.metaKey)) return;
  const editor = e.currentTarget;
  const value = editor.value;
  const pos = editor.selectionStart;
  const lineStart = value.lastIndexOf("\n", pos - 1) + 1;
  const lineEnd = value.indexOf("\n", pos) === -1 ? value.length : value.indexOf("\n", pos);
  const link = linkAt(value.slice(lineStart, lineEnd), pos - lineStart);
  if (!link) return;
  e.preventDefault();
  if (link.wikilink !== undefined) openWikilink(link.wikilink);
  else openLink(link.url);
}

// The link in `line` that covers offset `at`: { wikilink: target } or
// { url }, or null.
function linkAt(line, at) {
  const patterns = [
    [/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, (m) => ({ wikilink: m[1] })],
    // [text](url "title"); the URL may contain one level of parentheses.
    [/\[[^\]]*\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (m) => urlLink(m[1], true)],
    [/<([a-z][a-z0-9+.-]*:[^>\s]+)>/gi, (m) => urlLink(m[1])],
  ];
  for (const [re, toLink] of patterns) {
    for (const m of line.matchAll(re)) {
      if (m.index <= at && at <= m.index + m[0].length) return toLink(m);
    }
  }
  // A bare URL: the whitespace-delimited word under the click.
  let start = at;
  let end = at;
  while (start > 0 && !/\s/.test(line[start - 1])) start--;
  while (end < line.length && !/\s/.test(line[end])) end++;
  const url = bareUrl(line.slice(start, end));
  return url ? { url } : null;
}

// { url } for a link target, with Markdown's backslash escapes undone (e.g. a
// Zotero link's "page=7\&annotation"); null if it isn't a URL (or, from a
// [text](#heading) link, a heading of this note).
function urlLink(target, allowHeading = false) {
  const url = target.replace(/\\(.)/g, "$1");
  if (allowHeading && /^#\S+$/.test(url)) return { url };
  return /^([a-z][a-z0-9+.-]*:\/\/|mailto:)\S+$/i.test(url) ? { url } : null;
}

// A bare URL in a whitespace-delimited word, without the brackets or
// sentence punctuation around it.
function bareUrl(word) {
  return urlLink(word.replace(/^[<([]+/, "").replace(/[>)\].,;:!?'"]+$/, ""))?.url ?? null;
}

// Open a URL/app-protocol link with the OS. In the packaged native window links
// can't spawn a browser tab, so hand them to the pywebview bridge; in a real
// browser, fall back to window.open / an anchor click for custom schemes.
function openExternalUrl(href) {
  if (!href) return;
  if (window.pywebview?.api?.open_external) {
    window.pywebview.api.open_external(href);
  } else if (/^(https?:|mailto:)/i.test(href)) {
    window.open(href, "_blank", "noopener");
  } else {
    // App/custom protocols (zotero://, file://, obsidian://, …): trigger the
    // OS handler via an anchor click — avoids leaving a blank tab behind.
    const a = document.createElement("a");
    a.href = href;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}

function showStatus(message, isError = false) {
  const statusBar = document.getElementById("status-bar");
  const statusMessage = document.getElementById("status-message");
  if (statusBar && statusMessage) {
    statusMessage.textContent = message;
    statusBar.classList.toggle("error", isError);
    statusBar.classList.add("visible");
    clearTimeout(statusBar._hideTimer);
    statusBar._hideTimer = setTimeout(
      () => statusBar.classList.remove("visible", "error"),
      isError ? 8000 : 3000,
    );
  }
}

// ===== HELP =====

async function openHelpDialog() {
  const dialog = document.getElementById("help-dialog");
  const content = document.getElementById("help-content");

  try {
    const response = await fetch("/help.md");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const markdown = await response.text();
    // Use renderMarkdownBody to get proper processing of superscript, subscript, etc.
    const html = renderMarkdownBody(markdown);
    content.innerHTML = html;
    dialog.showModal();

    // Wire up anchor links inside the dialog to scroll to headings.
    // Important: scroll within the content container only, don't affect window scroll.
    content.querySelectorAll('a[href^="#"]').forEach((link) => {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        const targetId = link.getAttribute("href").slice(1);
        const target = content.querySelector(`#${CSS.escape(targetId)}`);
        if (target) {
          // Scroll within the content container, not the window
          const offset = target.offsetTop - content.offsetTop;
          content.scrollTo({ top: offset, behavior: "smooth" });
        }
      });
    });
  } catch (error) {
    showStatus(`Failed to load help: ${error.message || error}`, true);
  }
}

function closeHelpDialog() {
  const dialog = document.getElementById("help-dialog");
  dialog.close();
}

// ===== MAIN =====

document.addEventListener("DOMContentLoaded", () => {
  setTimeout(initialize, 100);
});
