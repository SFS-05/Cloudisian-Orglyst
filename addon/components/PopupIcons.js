/* global React */
/**
 * Stroke icons for the popup navigation (inline SVG: no icon font, no request).
 * The Agent mark is the Agent app's own: sparkles in a gradient orb.
 */
const h = React.createElement;

const PATHS = Object.freeze({
  // Search with a spark: find anything.
  command: "M10 6a6 6 0 1 0 0 12 6 6 0 0 0 0-12Z M20.5 21.5l-6.2-6.2 M19 1.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8Z",
  // Linked insight nodes: understand how things connect.
  intelligence: "M6 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z M18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z M9 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"
    + " M7.7 6.2 16.2 7.3 M6.8 6.8l1.6 10.4 M16.9 8.7l-6.6 9.2 M19 14l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7Z",
  // A pulse over a baseline: something is happening in the org.
  monitor: "M3 12h4l2.5-6 4 12 2.5-6H21",
  sparkles: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z",
  refresh: "M3 12a9 9 0 0 1 15.5-6.2L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-15.5 6.2L3 16 M3 21v-5h5",
  back: "M15 18l-6-6 6-6",
  external: "M14 4h6v6 M20 4l-9 9 M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  chevron: "M9 6l6 6-6 6",
  clock: "M12 7v5l3 2 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z",
  bolt: "M13 2 4 14h7l-1 8 9-12h-7Z",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z",
  layers: "M12 2 2 7l10 5 10-5-10-5Z M2 17l10 5 10-5 M2 12l10 5 10-5",
  gauge: "M12 14l4-4 M3.5 18a9 9 0 1 1 17 0",
  flow: "M5 3h6v6H5Z M13 15h6v6h-6Z M8 9v3a3 3 0 0 0 3 3h2",
  lock: "M6 11h12v10H6Z M8 11V7a4 4 0 0 1 8 0v4",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7 M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  target: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
  cube: "M12 2 3 7v10l9 5 9-5V7Z M3 7l9 5 9-5 M12 12v10",
  explore: "M4 4h7v7H4Z M13 4h7v7h-7Z M4 13h7v7H4Z M13 13h7v7h-7Z",
  compare: "M4 7h13l-3-3 M20 17H7l3 3",
  edit: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  // A document under a lens: look inside a record.
  inspect: "M6 3h9l4 4v6 M6 3v18h6 M15 3v4h4 M16.5 20a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M18.6 19.6 21 22",
  // A planet with an orbit: see a component from every side.
  orbit: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M3.5 15.5C1.6 13.2 4.4 9 9.6 6.6s10.3-2.4 11.4.2c1 2.4-2.2 6-7.2 8.4S5.2 17.6 3.5 15.5Z",
  // A clipboard with a check: an investigation and its result.
  investigate: "M9 4h6v3H9Z M9 5H6v16h12V5h-3 M9 13l2 2 4-4",
  wrench: "M14.7 6.3a4 4 0 0 0-5.4 5.1L3 17.7 6.3 21l6.3-6.3a4 4 0 0 0 5.1-5.4l-2.6 2.6-2.4-.6-.6-2.4Z",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5 M12 7v5l3 2",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z M20 20l-4.2-4.2",
  grid: "M4 4h6.5v6.5H4Z M13.5 4H20v6.5h-6.5Z M4 13.5h6.5V20H4Z M13.5 13.5H20V20h-6.5Z",
  sun: "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z M12 2.5v2 M12 19.5v2 M5.3 5.3l1.4 1.4 M17.3 17.3l1.4 1.4 M2.5 12h2 M19.5 12h2 M5.3 18.7l1.4-1.4 M17.3 6.7l1.4-1.4",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z",
  close: "M6 6l12 12 M18 6 6 18",
  check: "M5 12.5l4.5 4.5L19 7",
  help: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M9.5 9.5a2.6 2.6 0 0 1 5 .9c0 1.7-2.5 2.2-2.5 3.8 M12 17.2v.1",
  chat: "M4 5h16v11H9l-5 4Z",
  star: "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z",
  download: "M12 3v13 M7 11l5 5 5-5 M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
  logs: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8 M10 9H8",
  export: "M4 12v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6 M16 6l-4-4-4 4 M12 2v13",
  import: "M4 12v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6 M8 8l4 4 4-4 M12 12V2",
  sliders: "M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3 M1 14h6 M9 8h6 M17 16h6"
});

export function Icon({name, size = 16, className = "sfi-icon"}) {
  return h("svg", {className,
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true",
    focusable: "false"},
  h("path", {d: PATHS[name] || PATHS.sparkles}));
}

/** The Agent's mark (same as the Agent app): sparkles in a gradient orb. */
export function AgentOrb({size = "sm"}) {
  return h("span", {className: `sfi-orb sfi-orb--${size}`, "aria-hidden": "true"}, h(Icon, {name: "sparkles", size: size === "lg" ? 22 : 13}));
}
