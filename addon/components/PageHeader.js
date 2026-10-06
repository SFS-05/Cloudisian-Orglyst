/* global React */
import {orgEnvironment} from "../shared/org-environment.js";

let h = React.createElement;

/**
 * Reusable SLDS Page Header Component — the Orglyst brand bar on every page.
 *
 * Reads left to right like a breadcrumb: the Cloudisian · Orglyst lockup, the
 * org you are working in (with its environment when the extension knows it),
 * then the page title. Pages add their own controls through two slots.
 *
 * @param {Object} props - Component properties
 * @param {string} props.pageTitle - The main title to display in the header (left side)
 * @param {string} [props.subTitle] - Optional subtitle shown under the title (truncated)
 * @param {string} props.orgName - The Salesforce org name
 * @param {string} props.sfLink - Link to the Salesforce org home
 * @param {string} props.sfHost - The Salesforce host (used for localStorage keys)
 * @param {number} props.spinnerCount - Number of active loading operations
 * @param {string} props.userInitials - User's initials for avatar
 * @param {string} props.userFullName - User's full name
 * @param {string} props.userName - User's username
 * @param {string} [props.userError] - Optional error message to display in the popover (shows warning icon)
 * @param {string} [props.userErrorDescription] - Optional error description to display in the popover
 * @param {Array} [props.navItems] - Optional array of navigation items (slot)
 * @param {Array} [props.utilityItems] - Optional array of utility items (slot)
 * @param {string} [props.backLink] - Optional link for a back button shown before the org chip
 *
 * Example usage:
 *
 * h(PageHeader, {
 *   pageTitle: "Data Export",
 *   orgName: model.orgName,
 *   sfLink: model.sfLink,
 *   sfHost: model.sfHost,
 *   spinnerCount: model.spinnerCount,
 *   userInitials: model.userInitials,
 *   userFullName: model.userFullName,
 *   userName: model.userName,
 *   navItems: [
 *     h("li", {className: "slds-builder-header__nav-item"},
 *       h("button", {onClick: this.onNavClick}, "My Nav Item")
 *     )
 *   ],
 *   utilityItems: [
 *     h("div", {className: "slds-builder-header__utilities-item"},
 *       h("a", {href: "#", onClick: this.onAgentforce},
 *         h("span", {}, "Agentforce")
 *       )
 *     )
 *   ]
 * })
 */
export function PageHeader(props) {
  const {
    pageTitle,
    orgName,
    sfLink,
    sfHost,
    spinnerCount = 0,
    userInitials,
    userFullName,
    userName,
    userError = null,
    userErrorDescription = null,
    navItems = [],
    utilityItems = [],
    subTitle,
    backLink
  } = props;

  // A per-org header colour, when the user set one, becomes the bar's accent
  // rail: the org stays recognisable and the logo keeps its own colours.
  let customColor = null;
  try {
    const overrideColorsOption = JSON.parse(localStorage.getItem("overrideColorsOption") || "[]");
    const shouldOverride = overrideColorsOption.find(item => item.name === "header")?.checked;
    if (shouldOverride && sfHost) {
      customColor = localStorage.getItem(sfHost + "_customFavicon") || null;
    }
  } catch (e) {
    // If parsing fails, just use default styles
    console.error("Error reading color override settings:", e);
  }

  let environment = null;
  try {
    environment = orgEnvironment(sfHost, {local: localStorage, session: sessionStorage});
  } catch {
    environment = null;
  }

  const busy = spinnerCount > 0;
  const headerClass = "slds-builder-header sfir-header-override sfir-header"
    + (busy ? " sfir-header_busy" : "")
    + (environment?.key === "production" ? " sfir-header_production" : "")
    + (navItems.length > 0 ? " sfir-header_crowded" : "")
    + (customColor ? " sfir-header_custom" : "");

  return h("div", {className: "slds-builder-header_container"},
    h("header", {className: headerClass},
      // Brand: Cloudisian · Orglyst
      h("div", {className: "slds-builder-header__item sfir-header__brand sfir-border-none", title: "Orglyst by Cloudisian"},
        h("img", {className: "sfir-header__logo", src: "images/cloudisian-logo.png", alt: "Cloudisian", width: 76, height: 26}),
        h("span", {className: "sfir-header__divider", "aria-hidden": "true"}),
        h("span", {className: "sfir-header__product"}, "Org", h("span", {className: "sfir-header__product-accent"}, "lyst"))
      ),

      // Where you are: back to the record (optional), then the org chip
      h("div", {className: "slds-builder-header__item sfir-header__org sfir-border-none"},
        backLink ? h("a", {href: backLink, title: "Back to Record", "aria-label": "Back to record", className: "sfir-header__back"},
          h("svg", {className: "slds-icon slds-icon_xx-small", "aria-hidden": "true"},
            h("use", {xlinkHref: "symbols.svg#back"})
          )
        ) : null,
        h("a", {href: sfLink, title: orgName ? "Open " + orgName + " in Salesforce" : "Home", className: "sfir-header__org-link"},
          h("span", {className: "slds-badge slds-badge_lightest sfir-org-chip" + (environment ? " sfir-org-chip_" + environment.key : "")},
            h("span", {className: "slds-badge__icon slds-badge__icon_left sfir-org-chip__icon"},
              h("span", {className: "slds-icon_container slds-current-color", title: "Home"},
                h("svg", {className: "slds-icon slds-icon_xx-small", "aria-hidden": "true"},
                  h("use", {xlinkHref: "symbols.svg#home"})
                )
              )
            ),
            h("span", {className: "sfir-org-chip__name"}, orgName),
            environment ? h("span", {className: "sfir-org-chip__env", title: environment.description},
              h("span", {className: "sfir-org-chip__env-label"}, environment.label)
            ) : null
          )
        )
      ),

      h("span", {className: "sfir-header__crumb", "aria-hidden": "true"},
        h("svg", {className: "slds-icon slds-icon_xx-small"},
          h("use", {xlinkHref: "symbols.svg#chevronright"})
        )
      ),

      // Page title, with the subtitle (optional) on a second line
      h("div", {className: "slds-builder-header__item sfir-header__title sfir-border-none"},
        h("div", {className: "slds-builder-header__item-label slds-media slds-media_center"},
          h("div", {className: "slds-media__body sfir-header__title-body"},
            h("div", {className: "slds-text-heading_small"}, pageTitle),
            subTitle ? h("div", {className: "sfir-header__subtitle"},
              h("span", {className: "slds-truncate", title: subTitle}, subTitle)
            ) : null
          )
        )
      ),

      // Navigation slot (optional)
      navItems.length > 0
        ? h("nav", {className: "slds-builder-header__item slds-builder-header__nav sfir-header__nav sfir-border-none"},
          h("ul", {className: "slds-builder-header__nav-list"},
            ...navItems
          )
        ) : null,

      // Right side: Utilities
      h("div", {className: "slds-builder-header__item slds-builder-header__utilities sfir-header__utilities sfir-border-none"},
        // Spinner while the page is loading
        !busy ? null
        : h("div", {className: "slds-builder-header__utilities-item sfir-header__spinner sfir-border-none"},
          h("div", {className: "slds-is-relative"},
            h("div", {
              role: "status",
              className: "slds-spinner slds-spinner_x-small slds-spinner_brand"
            },
            h("span", {className: "slds-assistive-text"}, "Loading"),
            h("div", {className: "slds-spinner__dot-a"}),
            h("div", {className: "slds-spinner__dot-b"})
            )
          )
        ),

        // Custom utility items slot
        ...utilityItems,

        // User avatar (always present at the end)
        h("div", {className: "slds-builder-header__utilities-item sfir-header__user sfir-border-none"},
          h("div", {className: "slds-media__body sfir-display-popover-trigger", tabIndex: 0, "aria-describedby": "popover-body-id"},
            h("span", {className: "slds-avatar slds-avatar_circle"},
              userError
                ? h("span", {className: "slds-avatar__initials slds-avatar__initials_inverse sfir-header__avatar_error", title: "User Error"},
                  h("span", {className: "slds-icon_container"},
                    h("svg", {className: "slds-icon slds-icon_x-small", "aria-hidden": "true"},
                      h("use", {xlinkHref: "symbols.svg#warning"})
                    )
                  )
                )
                : h("abbr", {className: "slds-avatar__initials slds-avatar__initials_inverse", title: userFullName || undefined}, userInitials)
            ),
            h("section", {className: "sfir-display-popover-target slds-popover slds-nubbin_top-right sfir-header__popover"},
              h("div", {id: "popover-body-id", className: "slds-popover__body"},
                h("p", {className: "sfir-header__popover-eyebrow"}, userError ? "Salesforce user" : "Signed in as"),
                h("p", {},
                  h("strong", {className: "slds-truncate"}, userError || userFullName),
                ),
                h("p", {className: "slds-truncate sfir-header__popover-detail"}, userErrorDescription || userName)
              )
            )
          )
        )
      ),

      // Bottom accent rail: the brand sweep, the org's colour when set, rose on production
      h("span", {className: "sfir-header__rail", "aria-hidden": "true", style: customColor ? {background: customColor} : {}})
    )
  );
}
