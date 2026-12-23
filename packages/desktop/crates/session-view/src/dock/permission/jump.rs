//! Jump to request: the permission card's button that scrolls the chat to the message whose tool
//! call asked (`source` of type `"tool"`). It sits after `perm-details` in the card's heading
//! row, or at the end of the prompt row when the card has no heading.

use std::rc::Rc;

use opencode_i18n::t;
use rune::{El, Tx, icon};
use rune_theme_opencode::icons as ic;

use crate::dock::{BoundRequest, DockHost, header_icon_btn, ops};
use crate::palette::Pal;

/// `perm-jump`, the dock's header icon button. Its negative block margin keeps the 20 pt heading
/// row's height, so the card does not grow when a request carries its link.
pub(super) fn button<S: DockHost>(p: &Pal, bound: Rc<BoundRequest>, live: bool) -> El {
    let glyph = icon(&ic::ARROW_UP, 16.0).color(p.icon_muted);
    let b = header_icon_btn(p, "perm-jump", t!("rune.permission.jump"), glyph, live).my(-4.0);
    if !live {
        return b;
    }
    b.on_press(crate::dock::in_scope(move |s: &mut S, tx: &mut Tx| {
        if ops::perm_matches_bound(s, &bound) {
            s.dock_jump(tx, &bound.id);
        }
    }))
}
