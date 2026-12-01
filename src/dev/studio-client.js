export function installStudioBridge(view) {
  const locations = new WeakMap();
  view.__NIRAL_STUDIO__ = { mark: (element, location) => locations.set(element, location) };
  if (view.parent === view || !["localhost", "127.0.0.1", "[::1]"].includes(view.location.hostname)) return;
  let peer;
  let inspecting = false;
  let outline;
  const send = value => peer && view.parent.postMessage({ ...value, channel: peer.channel, type: "niral-studio" }, peer.origin);
  const hide = () => { outline?.remove(); outline = null; };
  const locate = event => event.composedPath().find(element => locations.has(element));
  view.addEventListener("message", event => {
    if (event.source !== view.parent || event.data?.type !== "niral-studio" || typeof event.data.channel !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(event.data.channel)) return;
    try { const origin = new URL(event.origin); if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") return; } catch { return; }
    if (peer && (peer.origin !== event.origin || peer.channel !== event.data.channel)) return;
    peer = { origin: event.origin, channel: event.data.channel };
    inspecting = event.data.inspect === true;
    if (!inspecting) hide();
    send({ ready: true, pathname: view.location.pathname + view.location.search + view.location.hash });
  });
  view.addEventListener("pointermove", event => {
    if (!inspecting) return;
    const element = locate(event);
    if (!element) return hide();
    const rect = element.getBoundingClientRect();
    if (!outline) { outline = view.document.createElement("div"); view.document.body.append(outline); }
    outline.style.cssText = `position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #d79813;background:#d798131a;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;`;
  }, true);
  view.addEventListener("click", event => {
    if (!inspecting) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const element = locate(event);
    if (element) send({ location: locations.get(element), tag: typeof element.localName === "string" ? element.localName : null });
  }, true);
  view.addEventListener("keydown", event => {
    if (event.key === "Escape") { inspecting = false; hide(); send({ inspect: false }); }
  });
  view.addEventListener("pagehide", hide);
}
