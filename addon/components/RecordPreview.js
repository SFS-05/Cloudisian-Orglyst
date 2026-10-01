/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Record preview and quick edit, inside Command.
 *
 * Shows the record's key fields with the running user's own edit rights,
 * copies its Id or link, and changes one field at a time: the new value is
 * checked, shown next to the old one, and only saved after "Save change".
 */
import {coerceValue} from "../shared/record-preview-service.js";
import {servicesFor} from "./popup-services.js";
import {copyToClipboard} from "../utils.js";
import {Icon} from "./PopupIcons.js";

const h = React.createElement;

function inputFor(field, value, onChange, onKeyDown) {
  const common = {className: "sfi-edit__input", "aria-label": `New value for ${field.label}`, onKeyDown};
  if (field.type === "boolean") {
    return h("select", {...common, value: String(value), onChange: event => onChange(event.target.value)},
      h("option", {value: "true"}, "Yes"), h("option", {value: "false"}, "No"));
  }
  if (field.type === "picklist") {
    return h("select", {...common, value: value ?? "", onChange: event => onChange(event.target.value)},
      field.nillable ? h("option", {value: ""}, "(none)") : null,
      (field.picklistValues || []).map(option => h("option", {key: option.value, value: option.value}, option.label)));
  }
  if (field.type === "textarea") return h("textarea", {...common, rows: 3, value: value ?? "", onChange: event => onChange(event.target.value)});
  return h("input", {...common,
    type: field.type === "date" ? "date" : (["double", "currency", "percent", "int"].includes(field.type) ? "number" : "text"),
    value: value ?? "",
    onChange: event => onChange(event.target.value)});
}

export default class RecordPreview extends React.PureComponent {
  constructor(props) {
    super(props);
    this.state = {loading: true, data: null, error: null, editing: null, confirm: null, saving: false, message: null};
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    this.load();
  }

  componentDidUpdate(prevProps) {
    if (prevProps.subject?.recordId !== this.props.subject?.recordId) this.load();
  }

  componentWillUnmount() {
    this.mounted = false;
  }

  set(update) {
    if (this.mounted) this.setState(update);
  }

  async service() {
    const {sfHost, sfConn, apiVersion} = this.props;
    return (await servicesFor(sfHost, sfConn, apiVersion)).preview;
  }

  async load() {
    const {recordId, objectApiName} = this.props.subject;
    this.set({loading: true, error: null, editing: null, confirm: null});
    try {
      const data = await (await this.service()).preview(recordId, objectApiName);
      this.set({data, loading: false});
    } catch (error) {
      this.set({loading: false, error});
    }
  }

  // Keys typed while editing are text, never popup shortcuts.
  stop = event => {
    event.stopPropagation();
    if (event.key === "Escape") this.set({editing: null, confirm: null});
  };

  review() {
    const {data, editing} = this.state;
    const field = data.fields.find(item => item.name === editing.name);
    try {
      const value = coerceValue(field, editing.value);
      const shown = value === null ? "(empty)" : (field.type === "boolean" ? (value ? "Yes" : "No") : String(value));
      this.set({confirm: {name: field.name, label: field.label, from: field.display ?? "(empty)", to: shown, input: editing.value}, message: null});
    } catch (error) {
      this.set({message: {type: "error", text: error.message}});
    }
  }

  async save() {
    const {data, confirm} = this.state;
    this.set({saving: true, message: null});
    try {
      const refreshed = await (await this.service()).update(data, confirm.name, confirm.input);
      this.set({data: refreshed, saving: false, confirm: null, editing: null, message: {type: "ok", text: `Saved: ${confirm.label} is now ${confirm.to}.`}});
    } catch (error) {
      this.set({saving: false, confirm: null, message: {type: "error", text: `Not saved: ${error.message}`}});
    }
  }

  copy(value, what) {
    copyToClipboard(value);
    this.set({message: {type: "ok", text: `${what} copied.`}});
  }

  render() {
    const {onClose, onAction, linkTarget, pinned, onTogglePin} = this.props;
    const {loading, data, error, editing, confirm, saving, message} = this.state;
    return h("section", {className: "sfi-preview", "aria-label": "Record preview"},
      h("div", {className: "sfi-tool-view__bar"},
        h("button", {type: "button", className: "sfi-back", onClick: onClose, "aria-label": "Close preview"}, h(Icon, {name: "back", size: 13}), "Back"),
        h("span", {className: "sfi-tool-view__title"}, "Record preview")),
      loading ? h("p", {className: "sfi-loading", role: "status"}, "Loading the record…") : null,
      error ? h("p", {className: "sfi-unavailable", role: "alert"}, h("strong", null, "Unavailable"), ` · ${error.message}`) : null,
      data ? h("div", {className: "sfi-card sfi-preview__card"},
        h("div", {className: "sfi-preview__head"},
          h("div", null, h("small", null, data.objectLabel), h("strong", null, data.name || data.recordId)),
          h("button", {type: "button",
            className: `sfi-pin${pinned ? " is-pinned" : ""}`,
            "aria-pressed": pinned ? "true" : "false",
            title: pinned ? "Unpin" : "Pin to Command",
            "aria-label": pinned ? "Unpin" : "Pin to Command",
            onClick: () => onTogglePin({key: `record:${data.recordId}`,
              group: "Records",
              label: data.name || data.recordId,
              detail: data.objectLabel,
              href: data.url,
              external: true})}, pinned ? "★" : "☆")),
        h("div", {className: "sfi-actions"},
          h("button", {type: "button", className: "sfi-action", onClick: () => this.copy(data.recordId, "Id")}, "Copy Id"),
          data.url ? h("button", {type: "button", className: "sfi-action", onClick: () => this.copy(data.url, "Link")}, "Copy link") : null,
          data.url ? h("a", {className: "sfi-action", href: data.url, target: linkTarget, rel: "noopener"}, "Open") : null,
          h("button", {type: "button",
            className: "sfi-action",
            onClick: () => onAction({type: "tool", kind: "sobject", recordId: data.recordId, objectApiName: data.objectApiName})}, "Record tools")),
        h("dl", {className: "sfi-fields"}, data.fields.map(field => h("div", {key: field.name, className: "sfi-field"},
          h("dt", null, field.label),
          editing?.name === field.name && !confirm
            ? h("dd", {className: "sfi-edit"},
              inputFor(field, editing.value, value => this.set({editing: {...editing, value}}), this.stop),
              h("button", {type: "button", className: "sfi-action", onClick: () => this.review()}, "Review change"),
              h("button", {type: "button", className: "sfi-open", onClick: () => this.set({editing: null})}, "Cancel"))
            : h("dd", null, h("span", null, field.display ?? "—"),
              field.editable && !confirm ? h("button", {type: "button",
                className: "sfi-edit__start",
                title: `Edit ${field.label}`,
                "aria-label": `Edit ${field.label}`,
                onClick: () => this.set({editing: {name: field.name, value: field.type === "boolean" ? String(Boolean(field.value)) : (field.value ?? "")},
                  message: null})}, h(Icon, {name: "edit", size: 11})) : null)))),
        confirm ? h("div", {className: "sfi-confirm", role: "alertdialog", "aria-label": "Confirm change"},
          h("p", null, "Change ", h("strong", null, confirm.label), " from ", h("strong", null, confirm.from), " to ", h("strong", null, confirm.to), "?"),
          h("p", {className: "sfi-evidence"}, "Saved as you, with your Salesforce permissions and validation rules."),
          h("div", {className: "sfi-actions"},
            h("button", {type: "button", className: "sfi-action sfi-action--primary", disabled: saving, onClick: () => this.save()},
              saving ? "Saving…" : "Save change"),
            h("button", {type: "button", className: "sfi-action", disabled: saving, onClick: () => this.set({confirm: null})}, "Cancel"))) : null,
        message ? h("p", {className: message.type === "error" ? "sfi-unavailable" : "sfi-saved", role: "status"}, message.text) : null,
        h("p", {className: "sfi-evidence"}, "Compact layout fields · edit icons only where you can update the field")) : null);
  }
}
