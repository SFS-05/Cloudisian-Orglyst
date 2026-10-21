/* global React */
/**
 * Theme & appearance: Light or Dark, and one of the Orglyst themes. A choice
 * applies at once and is remembered in this browser (shared/themes.js). Used
 * as the popup header's popover and, larger, on Options > Appearance.
 */
import {THEMES} from "../shared/themes.js";
import {Icon} from "./PopupIcons.js";

const h = React.createElement;

export default function ThemePicker({appearance, onChange, onClose = null, studioHref = null, large = false}) {
  return h("div", {className: `sfi-theme${large ? " sfi-theme--large" : ""}`},
    h("div", {className: "sfi-theme__head"},
      h("div", null, h("h3", {className: "sfi-theme__title"}, "Theme & appearance"), h("small", null, "Apply instantly")),
      onClose ? h("button", {type: "button", className: "sfi-theme__close", "aria-label": "Close theme and appearance", onClick: onClose},
        h(Icon, {name: "close", size: 14})) : null),
    h("div", {className: "sfi-theme__modes", role: "group", "aria-label": "Appearance"},
      [["light", "Light", "sun"], ["dark", "Dark", "moon"]].map(([mode, label, icon]) => h("button", {key: mode,
        type: "button",
        className: appearance.mode === mode ? "is-active" : "",
        "aria-pressed": appearance.mode === mode ? "true" : "false",
        onClick: () => onChange({mode})}, h(Icon, {name: icon, size: 14}), label))),
    h("div", {className: "sfi-theme__grid", role: "group", "aria-label": "Theme"}, THEMES.map(theme => {
      const active = appearance.theme === theme.id;
      return h("button", {key: theme.id,
        type: "button",
        className: `sfi-theme__option${active ? " is-active" : ""}`,
        "aria-pressed": active ? "true" : "false",
        title: theme.description,
        onClick: () => onChange({theme: theme.id})},
      h("span", {className: "sfi-theme__swatch", style: {background: theme.swatch}, "aria-hidden": "true"}),
      h("span", {className: "sfi-theme__name"}, theme.label),
      active ? h(Icon, {name: "check", size: 14, className: "sfi-theme__check"}) : null);
    })),
    studioHref ? h("a", {className: "sfi-theme__studio", href: studioHref, target: "_blank", rel: "noopener"},
      "Open full Theme Studio", h(Icon, {name: "chevron", size: 12})) : null);
}
