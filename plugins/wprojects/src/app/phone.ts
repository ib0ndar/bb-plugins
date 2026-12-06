/** The one phone switch, touch and narrow (plugins/design/DESIGN.md §1; the CSS twin is in plugins/design/tokens.css).
 * It scales sizes only. A narrow desktop window is not a phone. phone.test.ts keeps this string equal to the tokens' query. */
export const PHONE_QUERY = '(max-width: 767.98px) and (pointer: coarse)';

/** bb's own narrow layout: below its mobile width (any pointer) the sidebar is a drawer panel, present even while closed.
 * Layout that needs the room (header project switcher, stacked panes, bottom sheets) follows this, not a breakpoint;
 * CSS uses `:where(:root:has(<DRAWER_SELECTOR>))`, and phone.test.ts keeps every copy equal to this string. */
export const DRAWER_SELECTOR = '[data-sidebar="panel"][data-vaul-drawer-direction]';
export const isDrawerLayout = (): boolean => typeof document !== 'undefined' && document.querySelector(DRAWER_SELECTOR) !== null;
