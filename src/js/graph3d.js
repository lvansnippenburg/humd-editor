// The graph in 3D (WebGL, with the vendored 3d-force-graph): the same nodes and
// links as the flat graph of graph.js, turned around by dragging the background.
// The library (1.5 MB) is loaded the first time the 3D view is shown.
//
// graph.js imports this module and this one imports graph.js: nothing here
// uses graph.js before drawGraph3D is called.

import {
  createNotePreview,
  nodeColour,
  linkColour,
  openNode,
  CURRENT_NOTE_COLOR,
  CENTRE_RADIUS,
} from "/js/graph.js";

const LIBRARY_URL = "/js/vendor/3d-force-graph.min.js";

let library = null;
function loadLibrary() {
  if (window.ForceGraph3D) return Promise.resolve(window.ForceGraph3D);
  library ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = LIBRARY_URL;
    script.onload = () => resolve(window.ForceGraph3D);
    script.onerror = () => {
      library = null; // try again next time
      script.remove();
      reject(new Error("could not load the 3D graph library"));
    };
    document.head.appendChild(script);
  });
  return library;
}

const NODE_OPACITY = 0.9;
const FADED_ALPHA = 0.12;
const LINK_ALPHA = 0.45;
const HOVERED_LINK_ALPHA = 0.95;
const LINK_DISTANCE = 30;
const CHARGE = -120;
const FLY_DISTANCE = 160; // from a node the camera flies to
const FLY_MS = 1000;
const DOUBLE_CLICK_MS = 400;
const HALO_SCALE = 1.35;
const HALO_OPACITY = 0.25;
const MIN_FIT_DISTANCE = 220; // so a small graph isn't shown huge
const FIT_MS = 750;
const ROTATE_SPEED = 0.6;

const withAlpha = (colour, alpha) => {
  const c = window.d3.color(colour);
  if (!c) return colour;
  c.opacity = alpha;
  return c.formatRgb();
};

// Draw `nodes` and `links` in 3D in `container`, in place of what was there.
// With `centerId`, that node stays in the middle. Returns the same kind of
// drawing as drawGraph in graph.js.
export function drawGraph3D(
  container,
  { nodes, links },
  { centerId, currentNoteId, onDocumentClick, loadNoteText, records, loadRecord, rotate },
) {
  const el = document.createElement("div");
  el.className = "graph-canvas-3d";
  container.appendChild(el);
  const overlay = document.createElement("div");
  overlay.className = "graph-labels-3d";

  const centerNode = nodes.find((n) => n.id === centerId);
  if (centerNode) {
    centerNode.radius = Math.max(centerNode.radius, CENTRE_RADIUS);
    centerNode.fx = centerNode.fy = centerNode.fz = 0;
  }
  const currentNode = nodes.find((n) => n.id === currentNoteId);

  const preview = createNotePreview(container, loadNoteText);
  let graph = null;
  let stopped = false;
  let frame = 0;
  let hovered = null;
  let focused = null; // the node found with the search
  let lit = null; // {nodes, links} around the hovered or found node; null: all
  let pointer = null;
  let lastClick = { node: null, time: 0 };
  let halo = null;
  let fitTimer = null;

  const around = (d) => {
    const litLinks = new Set(links.filter((l) => l.source === d || l.target === d));
    const litNodes = new Set([d]);
    for (const l of litLinks) litNodes.add(l.source).add(l.target);
    return { nodes: litNodes, links: litLinks };
  };

  // Labels, as HTML over the canvas: the centred node, the current note, the
  // node found, and a hovered tag or record (a note shows its preview).
  const labelEls = new Map(); // node -> element
  const updateLabels = () => {
    const wanted = new Set([centerNode, currentNode, focused].filter(Boolean));
    if (hovered && hovered.type !== "document") wanted.add(hovered);
    for (const [node, label] of labelEls) {
      if (!wanted.has(node)) {
        label.remove();
        labelEls.delete(node);
      }
    }
    for (const node of wanted) {
      let label = labelEls.get(node);
      if (!label) {
        label = document.createElement("div");
        label.className = "graph-label-3d";
        overlay.appendChild(label);
        labelEls.set(node, label);
      }
      const name = document.createElement("div");
      name.textContent = node.label;
      label.replaceChildren(name);
      if (node.details) {
        const details = document.createElement("div");
        details.className = "graph-label-details";
        details.textContent = node.details;
        label.appendChild(details);
      }
    }
  };

  // Each frame: the labels follow their nodes, and the current note gets its halo.
  const everyFrame = () => {
    frame = requestAnimationFrame(everyFrame);
    if (!graph) return;
    for (const [node, label] of labelEls) {
      if (node.x === undefined) continue;
      const { x, y } = graph.graph2ScreenCoords(node.x, node.y, node.z);
      // Below the sphere, however near it is.
      const top = graph.graph2ScreenCoords(node.x, node.y + node.radius, node.z);
      const below = Math.hypot(top.x - x, top.y - y) + 4;
      label.style.transform = `translate(${x}px, ${y}px) translate(-50%, ${below}px)`;
    }
    if (currentNode?.__threeObj && halo?.parent !== currentNode.__threeObj) addHalo(currentNode.__threeObj);
    if (halo) halo.material.opacity = lit && !lit.nodes.has(currentNode) ? FADED_ALPHA * HALO_OPACITY : HALO_OPACITY;
  };

  // A larger, see-through sphere around the current note, made from the note's
  // own sphere, as the library doesn't hand out three.js itself.
  const addHalo = (sphere) => {
    halo = new sphere.constructor(sphere.geometry, sphere.material.clone());
    halo.material.color.set(CURRENT_NOTE_COLOR);
    halo.material.transparent = true;
    halo.material.depthWrite = false;
    halo.scale.setScalar(HALO_SCALE);
    halo.raycast = () => {}; // not something to hover
    sphere.add(halo);
  };

  const nodeColourNow = (n) => withAlpha(nodeColour(n), !lit || lit.nodes.has(n) ? 1 : FADED_ALPHA);
  const linkColourNow = (l) =>
    withAlpha(linkColour(l), !lit ? LINK_ALPHA : lit.links.has(l) ? HOVERED_LINK_ALPHA : FADED_ALPHA);

  // Show what's hovered or found.
  const refresh = () => {
    const centre = hovered || focused;
    lit = centre ? around(centre) : null;
    updateLabels();
    if (!graph) return;
    graph
      .nodeColor(nodeColourNow)
      .linkColor(linkColourNow)
      .linkDirectionalArrowColor(linkColourNow)
      .linkDirectionalParticles((l) => (lit?.links.has(l) ? 2 : 0));
  };

  // A hovered record: fetch its details (once), showing "loading…" meanwhile.
  const showRecord = (d) => {
    const request = loadRecord?.(d);
    if (!request) return;
    d.details = "loading…";
    updateLabels();
    request.then((info) => {
      Object.assign(d, info);
      if (!stopped) updateLabels();
    });
  };

  const flyTo = (node) => {
    const distance = Math.hypot(node.x, node.y, node.z);
    const k = 1 + FLY_DISTANCE / (distance || 1);
    const position = distance < 1 ? { x: 0, y: 0, z: FLY_DISTANCE } : { x: node.x * k, y: node.y * k, z: node.z * k };
    graph.cameraPosition(position, { x: node.x, y: node.y, z: node.z }, FLY_MS);
  };

  // Bring all nodes into view, from the direction the camera looks from now.
  const fit = (ms = FIT_MS) => {
    const placed = nodes.filter((n) => n.x !== undefined);
    if (!graph || placed.length === 0) return;
    const mean = (axis) => placed.reduce((sum, n) => sum + n[axis], 0) / placed.length;
    const c = centerNode ? { x: 0, y: 0, z: 0 } : { x: mean("x"), y: mean("y"), z: mean("z") };
    const reach = Math.max(...placed.map((n) => Math.hypot(n.x - c.x, n.y - c.y, n.z - c.z) + n.radius));
    const camera = graph.camera();
    const halfFov = (camera.fov * Math.PI) / 360;
    const half = Math.min(halfFov, Math.atan(Math.tan(halfFov) * camera.aspect));
    const distance = Math.max(MIN_FIT_DISTANCE, (reach / Math.sin(half)) * 1.05);
    const { target } = graph.controls();
    let dir = { x: camera.position.x - target.x, y: camera.position.y - target.y, z: camera.position.z - target.z };
    const length = Math.hypot(dir.x, dir.y, dir.z);
    dir = length > 0 ? { x: dir.x / length, y: dir.y / length, z: dir.z / length } : { x: 0, y: 0, z: 1 };
    graph.cameraPosition(
      { x: c.x + dir.x * distance, y: c.y + dir.y * distance, z: c.z + dir.z * distance },
      c,
      ms,
    );
  };

  const onPointerMove = (event) => {
    pointer = { clientX: event.clientX, clientY: event.clientY };
    if (hovered?.type === "document") preview.move(pointer);
  };
  el.addEventListener("pointermove", onPointerMove);

  const resize = new ResizeObserver(() => {
    if (graph && container.clientWidth && container.clientHeight) {
      graph.width(container.clientWidth).height(container.clientHeight);
    }
  });

  loadLibrary()
    .then((ForceGraph3D) => {
      if (stopped) return;
      const background =
        getComputedStyle(container).getPropertyValue("--bg-primary").trim() || "#ffffff";
      graph = new ForceGraph3D(el, { controlType: "orbit" })
        .width(container.clientWidth || 800)
        .height(container.clientHeight || 600)
        .backgroundColor(background)
        .showNavInfo(false)
        .nodeId("id")
        .nodeRelSize(1)
        .nodeVal((n) => n.radius ** 3) // a sphere of the node's radius
        .nodeResolution(16)
        .nodeOpacity(NODE_OPACITY)
        .nodeLabel(() => "")
        .linkWidth((l) => (l.type === "document-link" ? 0.8 : l.type === "record-link" ? 0.5 : 0))
        .linkOpacity(1)
        .linkCurvature((l) => (l.type === "document-link" ? 0.15 : 0))
        .linkDirectionalArrowLength((l) => (l.type === "document-link" ? 4 : 0))
        .linkDirectionalArrowRelPos(1)
        .linkDirectionalParticleWidth(1.5)
        .showPointerCursor((obj) => obj.type === "document" || obj.type === "record")
        .warmupTicks(centerNode ? 300 : 0)
        .cooldownTicks(centerNode ? 100 : 400)
        .onNodeHover((node) => {
          hovered = node || null;
          preview.hide();
          if (node?.type === "document" && pointer) preview.show(node, pointer);
          if (node?.type === "record") showRecord(node);
          refresh();
        })
        .onNodeDrag(() => preview.hide())
        // Command+click or a double-click opens a note or record; a click flies to it.
        .onNodeClick((node, event) => {
          if ((event.metaKey || event.ctrlKey) && openNode(node, onDocumentClick, records)) return;
          const now = Date.now();
          if (lastClick.node === node && now - lastClick.time < DOUBLE_CLICK_MS) {
            lastClick = { node: null, time: 0 };
            preview.hide();
            openNode(node, onDocumentClick, records);
            return;
          }
          lastClick = { node, time: now };
          flyTo(node);
        });
      // Fit once the layout has (mostly) settled.
      let fitted = false;
      const fitOnce = () => {
        if (fitted || !graph) return;
        fitted = true;
        fit();
      };
      graph.onEngineStop(fitOnce);
      fitTimer = setTimeout(fitOnce, centerNode ? 0 : 1500);
      graph.d3Force("link").distance(LINK_DISTANCE).strength((l) => l.strength);
      graph.d3Force("charge").strength(CHARGE);
      const controls = graph.controls();
      controls.autoRotate = Boolean(rotate);
      controls.autoRotateSpeed = ROTATE_SPEED;
      graph.graphData({ nodes, links });
      el.appendChild(overlay);
      refresh();
      resize.observe(container);
      everyFrame();
    })
    .catch((err) => {
      if (stopped) return;
      console.error("3D graph:", err);
      const msg = document.createElement("div");
      msg.className = "graph-message";
      msg.textContent = `The 3D view is not available (${err.message}). Use the 2D button to go back.`;
      el.replaceChildren(msg);
    });

  updateLabels();

  return {
    nodes,
    stop() {
      stopped = true;
      clearTimeout(fitTimer);
      cancelAnimationFrame(frame);
      resize.disconnect();
      el.removeEventListener("pointermove", onPointerMove);
      preview.remove();
      if (graph) {
        // Give the WebGL context back: WebKit allows only a few at a time, and
        // the graph is drawn anew each time its tab is shown.
        const renderer = graph.renderer();
        try {
          graph._destructor();
          renderer.dispose();
          renderer.forceContextLoss();
        } catch (err) {
          console.warn("3D graph cleanup:", err);
        }
        graph = null;
      }
      el.remove();
    },
    focus(id) {
      focused = nodes.find((n) => n.id === id) || null;
      refresh();
      if (focused && graph && focused.x !== undefined) flyTo(focused);
      return Boolean(focused);
    },
    clearFocus() {
      focused = null;
      refresh();
    },
    zoomBy(factor) {
      if (!graph) return;
      const { target } = graph.controls();
      const { position } = graph.camera();
      const towards = (axis) => target[axis] + (position[axis] - target[axis]) / factor;
      graph.cameraPosition(
        { x: towards("x"), y: towards("y"), z: towards("z") },
        { x: target.x, y: target.y, z: target.z },
        300,
      );
    },
    fit: () => fit(),
    setRotate(on) {
      if (graph) graph.controls().autoRotate = on;
    },
  };
}
