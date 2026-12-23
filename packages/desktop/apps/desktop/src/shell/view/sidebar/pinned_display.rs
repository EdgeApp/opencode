//! What a pinned session row shows (`pinned_area.rs`): its title, project, status mark, muted
//! bell, selection and shortcut, resolved from its tab, its session or its closed tab.

use rune_kit::shell::TabItemStatus;

use super::pinned_area::SHORTCUT_LIMIT;
use crate::session::meta::status::MarksSnapshot;
use crate::session_menu::preferences;
use crate::tabs::pins::{self, PinRef};
use crate::App;
use opencode_kit::model;

pub(super) struct SessionDisplay<'a> {
    pub(super) title: String,
    pub(super) project: Option<&'a model::Project>,
    pub(super) status: Option<TabItemStatus>,
    pub(super) muted: bool,
    pub(super) active: bool,
    pub(super) shortcut: Option<usize>,
}

pub(super) fn resolve_session<'a>(s: &'a App, r: &PinRef, nav_order: &[&str], tabs: &pins::TabIndex<'a>, marks: Option<&MarksSnapshot<'_>>) -> SessionDisplay<'a> {
    let tab = tabs.get(r);
    let info = (r.server == *crate::servers::runtime::active(s)).then(|| s.session_untracked(&r.session_id)).flatten();
    let closed = s.gestures.closed.entries().find(|c| c.tab.is(&r.server, &r.session_id));
    let raw_title = info
        .map(|i| &*i.title)
        .or_else(|| tab.map(|t| t.title.as_str()))
        .or_else(|| closed.map(|c| c.tab.title.as_str()))
        .unwrap_or("");
    let title = crate::tabs::tab_title(raw_title);
    let project = info
        .and_then(|i| s.project_for_session(i))
        .or_else(|| tab.and_then(|t| crate::view::tab_strip::face(s, t).project))
        .or_else(|| s.checkout.project(&r.server, &r.session_id));
    let status = pins::status_of_tab(s, r, tab, marks).map(|st| match st {
        crate::TabStatus::Busy => TabItemStatus::Busy,
        crate::TabStatus::Attention => TabItemStatus::Attention,
        crate::TabStatus::Unread => TabItemStatus::Unread,
        crate::TabStatus::Failed => TabItemStatus::Failed,
    });
    let muted = preferences::muted(&r.server, &r.session_id);
    let active = pins::is_current(s, r);
    let shortcut = nav_order.iter().take(SHORTCUT_LIMIT).position(|u| pins::uid_eq(r, u)).map(|i| i + 1);
    SessionDisplay { title, project, status, muted, active, shortcut }
}
