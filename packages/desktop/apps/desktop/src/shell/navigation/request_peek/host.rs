//! The popover's side of `App`'s `DockHost` (`shell/view/composer.rs`): while the dock's face
//! runs in [`DockScope::Peek`] its calls read the popover's own `Dock` and the row's session,
//! on the row's server, parked or not. The chat's dock keeps today's answers.

use std::ops::ControlFlow;

use opencode_kit::model::{Pending, SessionInfo};
use opencode_kit::servers::ServerKey;
use rune::{El, Transition, Tx};
use rustc_hash::FxHashMap;
use session_view::dock::{Dock, DockChrome, DockScope, scope, with_scope};

use super::{PEEK, PEEK_DOCK, PeekRow, shown};
use crate::App;
use crate::question::reply::Action;

/// The popover's face lays out 420 pt less its 12 pt padding on each side.
pub(crate) const FACE_W: f32 = 396.0;

/// Whether the dock call running now is the popover's.
#[inline]
pub(crate) fn peeking() -> bool {
    scope() == DockScope::Peek
}

/// Whether `server` is the window's own, aliases included.
pub(crate) fn is_active(s: &App, server: &ServerKey) -> bool {
    crate::servers::runtime::same_peer_key(server, crate::servers::runtime::active(s))
}

pub(crate) fn dock(s: &App) -> &Dock {
    if peeking() { s.kernel.slots.get(&PEEK_DOCK) } else { s.kernel.slots.get(&crate::question::QUESTION) }
}

pub(crate) fn dock_mut(s: &mut App) -> &mut Dock {
    if peeking() { s.kernel.slots.get_mut(&PEEK_DOCK) } else { s.kernel.slots.get_mut(&crate::question::QUESTION) }
}

fn peek_row(s: &App) -> Option<&PeekRow> {
    shown(s).map(|o| &o.row)
}

pub(crate) fn shown_row(s: &App) -> Option<PeekRow> {
    peek_row(s).cloned()
}

pub(crate) fn session(s: &App) -> Option<&str> {
    peek_row(s).map(|r| &*r.session)
}

pub(crate) fn server(s: &App) -> Option<&str> {
    peek_row(s).map(|r| r.server.as_str())
}

/// A parked server's sessions by their parents, built once per read of its nav data so each hop
/// of a family walk is a lookup rather than a scan of every session.
struct Parents<'a>(FxHashMap<&'a str, &'a str>);

impl<'a> Parents<'a> {
    fn new(sessions: &'a [SessionInfo]) -> Self {
        Parents(sessions.iter().filter_map(|i| i.parent.as_deref().map(|p| (&*i.id, p))).collect())
    }

    /// The root of `id`.
    fn root<'b>(&self, id: &'b str) -> &'b str
    where
        'a: 'b,
    {
        let mut cur = id;
        for _ in 0..64 {
            match self.0.get(cur) {
                Some(&parent) if parent != cur => cur = parent,
                _ => break,
            }
        }
        cur
    }
}

/// Visits the open requests in `session`'s family on `server`: the family's own, never the
/// directory's global forms `App::pending_for` adds for the chat's dock, so the window's own
/// server and a parked one list the same.
pub(crate) fn visit_pending(s: &App, server: &ServerKey, session: &str, f: &mut dyn FnMut(&Pending) -> ControlFlow<()>) {
    if is_active(s, server) {
        let root = s.root_of(session);
        for p in s.pending.iter().filter(|p| s.root_of(p.session()) == root) {
            if f(p).is_break() {
                return;
            }
        }
        return;
    }
    let _ = s.checkout.with_parked_nav(server, |link, _, _, _, _| {
        link.with_nav_data(|_, sessions, _, _, _, pending, _, _| {
            if pending.is_empty() {
                return;
            }
            let parents = Parents::new(sessions);
            let root = parents.root(session);
            for p in pending.iter().filter(|p| parents.root(p.session()) == root) {
                if f(p).is_break() {
                    return;
                }
            }
        })
    });
}

/// The popover row's open requests.
pub(crate) fn pending(s: &App, id: &str) -> Vec<Pending> {
    let Some(server) = peek_row(s).map(|r| r.server.clone()) else { return Vec::new() };
    let mut out = Vec::new();
    visit_pending(s, &server, id, &mut |p| {
        out.push(p.clone());
        ControlFlow::Continue(())
    });
    out
}

pub(crate) fn visit(s: &App, id: &str, f: &mut dyn FnMut(&Pending) -> ControlFlow<()>) {
    if let Some(server) = peek_row(s).map(|r| r.server.clone()) {
        visit_pending(s, &server, id, f);
    }
}

/// Whether `row` still waits on something the popover can show (`.0`), and the sessions in
/// its family whose requests the sidebar knows only by id (`.1`), to read.
pub(crate) fn waiting(s: &App, row: &PeekRow) -> (bool, Vec<String>) {
    let mut bodies = Vec::new();
    visit_pending(s, &row.server, &row.session, &mut |p| {
        let answered = matches!(p, Pending::Permission { .. }) && busy_on(s, &row.server, p.id());
        if !answered {
            bodies.push(p.id().to_owned());
        }
        ControlFlow::Continue(())
    });
    let mut missing = Vec::new();
    let mut note = |requests: &std::collections::HashSet<(String, String)>, root_of: &dyn Fn(&str) -> String| {
        let root = root_of(&row.session);
        for (session, id) in requests {
            if !bodies.iter().any(|b| b == id) && root_of(session) == root && !busy_on(s, &row.server, id) && !missing.contains(session) {
                missing.push(session.clone());
            }
        }
    };
    if is_active(s, &row.server) {
        note(rune::Tracked::untracked(&s.requests), &|id| s.root_of(id).to_owned());
    } else {
        let _ = s.checkout.with_parked_nav(&row.server, |link, _, _, _, _| {
            link.with_nav_data(|_, sessions, _, _, requests, _, _, _| {
                if requests.is_empty() {
                    return;
                }
                let parents = Parents::new(sessions);
                note(requests, &|id| parents.root(id).to_owned())
            })
        });
    }
    (!bodies.is_empty(), missing)
}

/// Visits the ids of the open requests in `session`'s family on `server`, as the sidebar knows
/// them (its `requests` set, bodies read or not), less approvals already answered.
pub(crate) fn visit_request_ids(s: &App, server: &ServerKey, session: &str, f: &mut dyn FnMut(&str) -> ControlFlow<()>) {
    let mut visit = |requests: &std::collections::HashSet<(String, String)>, root_of: &dyn Fn(&str) -> String| {
        let root = root_of(session);
        for (owner, id) in requests {
            if !busy_on(s, server, id) && root_of(owner) == root && f(id).is_break() {
                return;
            }
        }
    };
    if is_active(s, server) {
        visit(rune::Tracked::untracked(&s.requests), &|id| s.root_of(id).to_owned());
        return;
    }
    let _ = s.checkout.with_parked_nav(server, |link, _, _, _, _| {
        link.with_nav_data(|_, sessions, _, _, requests, _, _, _| {
            if requests.is_empty() {
                return;
            }
            let parents = Parents::new(sessions);
            visit(requests, &|id| parents.root(id).to_owned());
        })
    });
}

fn busy_on(s: &App, server: &ServerKey, id: &str) -> bool {
    s.kernel.slots.untracked(&crate::permission::PERMISSION_SENT).for_server(server).busy(id)
}

pub(crate) fn busy(s: &App, id: &str) -> bool {
    peek_row(s).is_some_and(|r| busy_on(s, &r.server, id))
}

pub(crate) fn waits(s: &App, id: &str) -> bool {
    let Some(r) = peek_row(s) else { return false };
    let mut found = false;
    visit_pending(s, &r.server, &r.session, &mut |p| {
        found = p.id() == id;
        if found { ControlFlow::Break(()) } else { ControlFlow::Continue(()) }
    });
    found
}

/// Whether the popover's row is on a parked server (or there is no row): its sessions are read
/// from that server's nav data, not the window's own.
pub(crate) fn parked(s: &App) -> bool {
    !peek_row(s).is_some_and(|r| is_active(s, &r.server))
}

/// The parked server's sessions as the popover's face asks after them (each one's parent and
/// label), by id. The face's family checks walk a request's parents on every tick and render, so
/// the map is built once per change of that server's session list (`home_data_stamp`) rather
/// than each hop scanning every session.
#[derive(Default)]
pub(super) struct ParkedSessions {
    stamp: Option<(ServerKey, u64)>,
    by_id: FxHashMap<Box<str>, ParkedEntry>,
}

/// A parked session's parent and label, as [`ParkedSessions`] keeps them.
struct ParkedEntry {
    parent: Option<Box<str>>,
    label: Option<String>,
}

/// A session on the popover row's parked server, read through `f` from [`ParkedSessions`].
fn parked_session<R>(s: &App, id: &str, f: impl FnOnce(&ParkedEntry) -> Option<R>) -> Option<R> {
    let server = peek_row(s)?.server.clone();
    let p = s.kernel.slots.try_untracked(&PEEK)?;
    let mut cache = p.parked.borrow_mut();
    let stamp = s.checkout.with_parked_nav(&server, |link, _, _, _, _| link.home_data_stamp())?;
    if cache.stamp.as_ref().is_none_or(|(k, v)| k != &server || *v != stamp) {
        let by_id = s
            .checkout
            .with_parked_nav(&server, |link, _, _, _, _| {
                link.with_nav_data(|_, sessions, _, _, _, _, _, _| {
                    sessions.iter().map(|i| (Box::from(&*i.id), ParkedEntry { parent: i.parent.as_deref().map(Box::from), label: label(i) })).collect()
                })
            })
            .flatten()
            .unwrap_or_default();
        *cache = ParkedSessions { stamp: Some((server, stamp)), by_id };
    }
    cache.by_id.get(id).and_then(f)
}

/// A session's parent on a parked server.
pub(crate) fn parked_parent(s: &App, id: &str) -> Option<String> {
    parked_session(s, id, |e| e.parent.as_deref().map(str::to_owned))
}

/// A session's label on a parked server: its title, else its agent, as the chat's dock labels it.
pub(crate) fn parked_label(s: &App, id: &str) -> Option<String> {
    parked_session(s, id, |e| e.label.clone())
}

/// The popover closed or moved to another row: the parked sessions it read are let go.
pub(super) fn forget_parked(p: &super::Peek) {
    *p.parked.borrow_mut() = ParkedSessions::default();
}

/// A session's label for a subagent's request: its title, else its agent.
pub(crate) fn label(info: &SessionInfo) -> Option<String> {
    let title = info.title.trim();
    if !title.is_empty() {
        return Some(title.to_owned());
    }
    let agent = info.agent.trim();
    (!agent.is_empty()).then(|| opencode_kit::model::capitalize(agent))
}

/// Runs `f` on the popover row's server: in place for the window's own, else checked out.
fn on_server(s: &mut App, f: impl FnOnce(&mut App)) {
    let Some(server) = peek_row(s).map(|r| r.server.clone()) else { return };
    if is_active(s, &server) {
        f(s);
    } else {
        let _ = crate::servers::runtime::with_server(s, &server, f);
    }
}

pub(crate) fn reply_permission(s: &mut App, id: &str, decision: &str) {
    on_server(s, |s| s.reply_permission(id, decision));
}

/// Sends the popover's answer to form `id`, read from the popover's own Dock (never the chat's,
/// which `App::submit_form` reads).
pub(crate) fn submit_form(s: &mut App, id: &str) {
    let fields = pending(s, session(s).unwrap_or_default())
        .into_iter()
        .find_map(|p| match p {
            Pending::Form { id: fid, fields, .. } if fid == id => Some(fields),
            _ => None,
        });
    let Some(answer) = fields.and_then(|fields| s.kernel.slots.get(&PEEK_DOCK).answer(id, &fields)) else {
        crate::status_toast::say(s, "Answer the questions first", "");
        return;
    };
    on_server(s, |s| s.send_form(id, Action::Reply(answer)));
}

pub(crate) fn dismiss_form(s: &mut App, id: &str) {
    on_server(s, |s| s.send_form(id, Action::Dismiss));
}

pub(crate) fn save_secret(s: &mut App, req: session_view::dock::secret::SaveRequest) {
    on_server(s, |s| s.save_secret_form(req));
}

pub(crate) fn auto_accept(s: &App, session: &str) -> bool {
    peek_row(s).is_some_and(|r| is_active(s, &r.server)) && s.auto_accepts(session)
}

/// The tallest the face gets: the surface's cap less what the popover lays out around the face,
/// as `view.rs` last measured them.
pub(crate) fn max_h(s: &App) -> Option<f32> {
    let p = s.kernel.slots.try_untracked(&PEEK)?;
    let (h, chrome) = (p.window_h.get(), p.chrome_h.get());
    (h > 0.0).then(|| (h * super::view::MAX_H - chrome).max(120.0))
}

pub(crate) fn note_slide_drawn(s: &App) {
    if let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
        p.slide_drawn.set(true);
    }
}

/// The window's height and the popover's height around its face (padding, header, rules, gaps
/// and footer), for [`max_h`].
pub(crate) fn note_heights(s: &App, window_h: f32, chrome_h: f32) {
    if let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
        p.window_h.set(window_h);
        p.chrome_h.set(chrome_h);
    }
}

/// The popover is the card: its face draws bare, without the fold, and with Jump in the footer.
pub(crate) const CHROME: DockChrome = DockChrome { framed: false, fold: false, jump: false };

/// The face has no motion of its own in the popover: its body cross-fades (`view.rs`).
pub(crate) fn face_transition() -> Transition {
    Transition::none()
}

/// Tags the popover's approval menu with its request, so [`super::poll`] dismisses it once the
/// face stops showing that request, as `kernel.rs`'s `poll_dock_morph` does for the chat's.
pub(crate) const MENU_TAG: &str = "peek-permission\0";

/// Whether the popover's face shows `id` and the request still waits on the row's server.
pub(crate) fn shows(s: &App, id: &str) -> bool {
    waits(s, id) && with_scope(DockScope::Peek, || session_view::dock::shown(s)).as_deref() == Some(id)
}

/// The approval's split menu, for the popover: its pick answers on the row's server, and only
/// while the face still shows that request.
pub(crate) fn permission_menu(s: &App, id: &str, trigger: El) -> El {
    use crate::popup::{Align, Item, Menu, MenuButton};
    const KEY: &str = "pk-perm-options";
    let id = id.to_owned();
    // VoiceOver reads the trigger as expanded while its menu is open, as the chat's does.
    trigger.key(KEY).expanded(s.popup.open_at(KEY)).menu_button(KEY, move |s: &mut App, tx: &mut Tx| {
        if !shows(s, &id) {
            return;
        }
        let menu = Menu::new(opencode_i18n::t!("rune.permission.options"))
            .item(Item::new("once", opencode_i18n::t!("ui.permission.allowOnce")))
            .above()
            .align(Align::End)
            .gap(6.0)
            .tag(format!("{MENU_TAG}{id}"));
        let id = id.clone();
        crate::popup::open_drawn(s, menu, KEY, tx, move |s: &mut App, picked, tx| {
            if let Some(decision) = picked
                && shows(s, &id)
            {
                with_scope(DockScope::Peek, || session_view::dock::permission::decide(s, &id, decision, tx));
            }
        });
    })
}

/// Jump to the asking message: the popover closes on its exit path and the row's server shows
/// the request's message.
pub(crate) fn jump(s: &mut App, tx: &mut Tx, id: &str) {
    let Some(r) = peek_row(s).cloned() else { return };
    let mut found = None;
    visit_pending(s, &r.server, &r.session, &mut |p| {
        if p.id() == id {
            found = p.tool().map(|link| (p.session().to_owned(), link.clone()));
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    });
    let Some((session, link)) = found else { return };
    super::close_then(s, super::Then::Jump { server: r.server, session, link }, tx);
}
