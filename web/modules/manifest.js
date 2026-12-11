// Every module the shell loads, in nav order. Adding a future module
// (Sarek gear, tasks, calendar) is one new folder + one line here —
// nothing else in shell/ needs to change.
//
// `path`/`css` are resolved relative to THIS file's own location (i.e.
// relative to web/modules/) via MODULES_BASE_URL in module-registry.js —
// not relative to whichever file happens to call import(), which is a
// different (and easy to get wrong) thing for dynamic imports.
export const MODULES_BASE_URL = import.meta.url;

export const MODULES = [
  // Start (2026-10-28): the portal Tor lands on after signing in -- see
  // that module's header comment.
  {
    id: "start",
    path: "./start/module.js",
    css: "./start/module.css",
  },
  {
    id: "command-center",
    path: "./command-center/module.js",
    css: "./command-center/module.css",
  },
  // Kanban (2026-12-10): board over public.todos -- see that module's header.
  {
    id: "kanban",
    path: "./kanban/module.js",
    css: "./kanban/module.css",
  },
  // Möten (2026-12-11): meeting transcripts, summaries and draft protocols.
  {
    id: "meetings",
    path: "./meetings/module.js",
    css: "./meetings/module.css",
  },
  {
    id: "morning-brief",
    path: "./morning-brief/module.js",
    css: "./morning-brief/module.css",
  },
  {
    id: "sarek-gear",
    path: "./sarek-gear/module.js",
    css: "./sarek-gear/module.css",
  },
  {
    id: "portfolio",
    path: "./portfolio/module.js",
    css: "./portfolio/module.css",
  },
  // archive ("Arkiv") is deliberately NOT here (2026-07-26) -- it's mounted
  // as a collapsible card inside the Morning Brief instead of its own tab,
  // see that module's mountArchiveCard. The module still default-exports a
  // full nav module, so giving it its own tab again is just uncommenting
  // the block below; nothing else changes.
  // { id: "archive", path: "./archive/module.js", css: "./archive/module.css" },
  // access-log ("Log") is deliberately NOT here any more (2026-07-25) --
  // it opens as a slide-out drawer instead of a normal nav tab now, see
  // shell/log-drawer.js, which loads it independently of this list.
];
